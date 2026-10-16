/**
 * `agent({ hostGate })` 宿主命令门：子代理成功返回后、写入 journal 前，
 * 在宿主上执行一条 shell 命令；非零退出 / 超时 / 管道超限 / 启动失败 → fail-closed。
 *
 * 与质量助手 `gate(thunk, validator)`（LLM/校验循环）不同——本模块是零 LLM
 * 的本地校验，命名刻意用 `hostGate` 避开冲突。
 *
 * journal 回放命中时不重跑（历史已通过）。无显式 timeout 时身份为命令字符串（对齐 #22）；
 * 显式 timeoutMs 以对象入哈希。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** 默认超时：本地 lint/test 常见上限；过长会卡住槽位。 */
export const DEFAULT_HOST_GATE_TIMEOUT_MS = 120_000;

/**
 * 写入 WorkflowError.details / 返回值时 stdout/stderr 单边天花板。
 * 仅用于 clip，不要拿去当 execFile `maxBuffer`。
 */
export const HOST_GATE_MAX_OUTPUT_BYTES = 8 * 1024;

/**
 * execFile 管道缓冲上限。须远大于 {@link HOST_GATE_MAX_OUTPUT_BYTES}，
 * 否则啰嗦但成功的 lint/test 会被 Node 当成 ERR_CHILD_PROCESS_STDIO_MAXBUFFER。
 */
export const HOST_GATE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/** 调用点可传字符串命令，或带可选超时的对象。 */
export type HostGateInput = string | { command: string; timeoutMs?: number };

/** 归一化后的宿主门：命令必有；timeoutMs 仅在调用点显式给出时保留。 */
export interface NormalizedHostGate {
  command: string;
  /** 毫秒；省略则 {@link DEFAULT_HOST_GATE_TIMEOUT_MS}。 */
  timeoutMs?: number;
}

/**
 * 校验并归一化调用点 `hostGate`。
 * - `undefined` → 跳过
 * - 字符串 / `{ command, timeoutMs? }` → 归一化
 * - 空串/仅空白 / 缺 command → TypeError（须省略选项，不可传空命令）
 * - timeoutMs 若给出：须为正有限整数，否则 TypeError
 */
export function normalizeHostGate(value: unknown): NormalizedHostGate | undefined {
  if (value === undefined) return undefined;

  let commandRaw: unknown;
  let timeoutRaw: unknown = undefined;
  if (typeof value === "string") {
    commandRaw = value;
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as { command?: unknown; timeoutMs?: unknown };
    commandRaw = obj.command;
    timeoutRaw = obj.timeoutMs;
    const keys = Object.keys(obj);
    for (const k of keys) {
      if (k !== "command" && k !== "timeoutMs") {
        throw new TypeError(`hostGate unknown field: ${k}`);
      }
    }
  } else {
    throw new TypeError("hostGate must be a string command or { command, timeoutMs? }");
  }

  if (typeof commandRaw !== "string") {
    throw new TypeError("hostGate.command must be a string");
  }
  const trimmed = commandRaw.trim();
  if (!trimmed) {
    throw new TypeError("hostGate must be a non-empty command (omit the option to skip)");
  }

  const out: NormalizedHostGate = { command: trimmed };
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
      throw new TypeError("hostGate.timeoutMs must be a positive finite number");
    }
    out.timeoutMs = Math.floor(timeoutRaw);
  }
  return out;
}

/**
 * 写入 journal 身份哈希的稳定形态。
 * 无显式 timeoutMs 时返回裸字符串（对齐 #22 resume）；显式 timeout 用对象。
 */
export function hostGateIdentity(
  gate: NormalizedHostGate,
): string | { command: string; timeoutMs: number } {
  return gate.timeoutMs !== undefined
    ? { command: gate.command, timeoutMs: gate.timeoutMs }
    : gate.command;
}

export interface HostGateSuccess {
  ok: true;
  status: 0;
  stdout: string;
  stderr: string;
}

export interface HostGateFailure {
  ok: false;
  /** 进程退出码；启动失败或超时时为 null。 */
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  /** stdout/stderr 超过 {@link HOST_GATE_MAX_BUFFER_BYTES}。 */
  maxBufferExceeded?: boolean;
  /** spawn/exec 底层错误文案（无进程时）。 */
  spawnError?: string;
}

export type HostGateOutcome = HostGateSuccess | HostGateFailure;

function clip(text: string, max = HOST_GATE_MAX_OUTPUT_BYTES): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function isMaxBufferError(err: { code?: string | number; message?: string }): boolean {
  return (
    err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
    /maxBuffer length exceeded/i.test(err.message ?? "")
  );
}

/**
 * 在宿主上执行 `command`（经 `/bin/sh -c`）。
 * cwd 须为已解析的绝对目录（调用方负责：显式 cwd > worktree > baseCwd）。
 */
export async function runHostGateCommand(options: {
  command: string;
  cwd: string;
  timeoutMs?: number;
}): Promise<HostGateOutcome> {
  const timeout = options.timeoutMs ?? DEFAULT_HOST_GATE_TIMEOUT_MS;
  try {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", options.command], {
      cwd: options.cwd,
      timeout,
      maxBuffer: HOST_GATE_MAX_BUFFER_BYTES,
      env: process.env,
    });
    return {
      ok: true,
      status: 0,
      stdout: clip(String(stdout ?? "")),
      stderr: clip(String(stderr ?? "")),
    };
  } catch (error) {
    const err = error as {
      code?: string | number;
      killed?: boolean;
      signal?: NodeJS.Signals | number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    const stdout = clip(String(err.stdout ?? ""));
    const stderr = clip(String(err.stderr ?? ""));
    // Node execFile：超时 → killed + signal；非零退出 → code 为数字退出码；
    // 管道超限 → ERR_CHILD_PROCESS_STDIO_MAXBUFFER；启动失败 → code 为字符串（如 ENOENT）。
    const timedOut = Boolean(err.killed && err.signal);
    if (timedOut) {
      return { ok: false, status: null, stdout, stderr, timedOut: true };
    }
    if (isMaxBufferError(err)) {
      return {
        ok: false,
        status: null,
        stdout,
        stderr,
        maxBufferExceeded: true,
        spawnError: err.message ?? String(error),
      };
    }
    if (typeof err.code === "number") {
      return { ok: false, status: err.code, stdout, stderr };
    }
    return {
      ok: false,
      status: null,
      stdout,
      stderr,
      spawnError: err.message ?? String(error),
    };
  }
}

/** 把失败结果收成短消息，写入 WorkflowError.message。 */
export function formatHostGateFailure(command: string, failure: HostGateFailure): string {
  if (failure.timedOut) {
    return `hostGate timed out: ${command}`;
  }
  if (failure.maxBufferExceeded) {
    return `hostGate output exceeded buffer limit: ${command}`;
  }
  if (failure.spawnError) {
    return `hostGate failed to start (${failure.spawnError}): ${command}`;
  }
  return `hostGate exited ${failure.status ?? "unknown"}: ${command}`;
}
