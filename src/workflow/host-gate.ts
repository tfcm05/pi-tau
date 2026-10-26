/**
 * `agent({ hostGate })` 宿主命令门：子代理成功返回后、写入 journal 前，
 * 在宿主上执行一条 shell 命令；非零退出 / 超时 / 管道超限 / 启动失败 → fail-closed。
 *
 * 与质量助手 `gate(thunk, validator)`（LLM/校验循环）不同——本模块是零 LLM
 * 的本地校验，命名刻意用 `hostGate` 避开冲突。
 *
 * journal 回放命中默认不重跑；对象设 `forceOnReplay: true` 时再跑，失败 → HOST_GATE_FAILED（不返回缓存）。
 * 无显式 timeout/cwd/env/forceOnReplay 时身份为命令字符串；显式字段以对象入哈希。
 */
import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";
import { isSensitivePath } from "../sealed-tool-policy/enforce.js";
import { isSensitiveEnvKey } from "./process-sandbox.js";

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

/** 调用点可传字符串命令，或带可选超时 / cwd / env 的对象。 */
export type HostGateInput =
  | string
  | {
      command: string;
      timeoutMs?: number;
      /** 绝对目录；须落在密封根（运行 baseCwd）内。省略则用 agent 有效 cwd。 */
      cwd?: string;
      /** 覆盖宿主 env 的键值；拒绝敏感键名。省略则继承 process.env。 */
      env?: Record<string, string>;
    };

/** 归一化后的宿主门：命令必有；可选字段仅在调用点显式给出时保留。 */
export interface NormalizedHostGate {
  command: string;
  /** 毫秒；省略则 {@link DEFAULT_HOST_GATE_TIMEOUT_MS}。 */
  timeoutMs?: number;
  /** realpath 后的绝对目录（已相对密封根校验）。 */
  cwd?: string;
  /** 排序后的稳定覆盖表（仅非敏感键）。 */
  env?: Record<string, string>;
  /**
   * journal 回放命中时仍再跑门命令（默认跳过）。
   * 依赖/环境会变、不能只信旧结果时打开。
   */
  forceOnReplay?: boolean;
}

/** journal 身份：无可选字段时为裸字符串；否则为只含已设字段的对象。 */
export type HostGateIdentity =
  | string
  | {
      command: string;
      timeoutMs?: number;
      cwd?: string;
      env?: Record<string, string>;
      forceOnReplay?: boolean;
    };

const ALLOWED_HOST_GATE_KEYS = new Set(["command", "timeoutMs", "cwd", "env", "forceOnReplay"]);

function isInsideSealRoot(sealRoot: string, candidate: string): boolean {
  if (candidate === sealRoot) return true;
  const rel = relative(sealRoot, candidate);
  return Boolean(rel) && !isAbsolute(rel) && !rel.split(/[\\/]/).some((s) => !s || s === "..");
}

/**
 * 校验 hostGate.cwd：绝对、存在目录、realpath 落在密封根内、非敏感路径。
 * `sealRoot` 为运行 baseCwd（已 realpath）。
 */
export function resolveHostGateCwd(cwd: string, sealRoot: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    throw new TypeError(
      `hostGate.cwd must be a non-empty absolute directory; got ${JSON.stringify(cwd)}`,
    );
  }
  if (!isAbsolute(trimmed)) {
    throw new TypeError(
      `hostGate.cwd must be an absolute directory; got ${JSON.stringify(cwd)}`,
    );
  }
  let resolved: string;
  try {
    resolved = realpathSync(trimmed);
    if (!statSync(resolved).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch {
    throw new TypeError(
      `hostGate.cwd must be an existing directory: ${JSON.stringify(cwd)}`,
    );
  }
  let sealReal: string;
  try {
    sealReal = realpathSync(sealRoot);
  } catch {
    sealReal = sealRoot;
  }
  if (!isInsideSealRoot(sealReal, resolved)) {
    throw new TypeError(
      `hostGate.cwd must be inside the sealed root ${JSON.stringify(sealReal)}; got ${JSON.stringify(resolved)}`,
    );
  }
  if (isSensitivePath(resolved, sealReal)) {
    throw new TypeError(
      `hostGate.cwd must not be a sensitive path: ${JSON.stringify(resolved)}`,
    );
  }
  return resolved;
}

/**
 * 校验并归一化 `env` 覆盖表：仅字符串键值；拒绝敏感键名；按键名排序以稳哈希。
 */
export function normalizeHostGateEnv(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(
      `hostGate.env must be a Record<string, string>; got ${JSON.stringify(value)}`,
    );
  }
  const raw = value as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw).sort()) {
    if (typeof key !== "string" || !key) {
      throw new TypeError(`hostGate.env keys must be non-empty strings; got ${JSON.stringify(key)}`);
    }
    if (isSensitiveEnvKey(key)) {
      throw new TypeError(`hostGate.env rejects sensitive key: ${JSON.stringify(key)}`);
    }
    const v = raw[key];
    if (typeof v !== "string") {
      throw new TypeError(
        `hostGate.env[${JSON.stringify(key)}] must be a string; got ${JSON.stringify(v)}`,
      );
    }
    out[key] = v;
  }
  return out;
}

/** 宿主 env + 覆盖（已校验）；敏感键不可由覆盖写入。 */
export function mergeHostGateEnv(
  overrides: Record<string, string> | undefined,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!overrides || Object.keys(overrides).length === 0) {
    return { ...parent };
  }
  return { ...parent, ...overrides };
}

/**
 * 校验并归一化调用点 `hostGate`。
 * - `undefined` → 跳过
 * - 字符串 / `{ command, timeoutMs?, cwd?, env? }` → 归一化
 * - 空串/仅空白 / 缺 command → TypeError（须省略选项，不可传空命令）
 * - cwd 若给出：须为非空字符串（realpath/密封根在绑定 sealRoot 时再校验）
 * - env 若给出：见 {@link normalizeHostGateEnv}
 * - timeoutMs 若给出：须为正有限整数，否则 TypeError
 */
export function normalizeHostGate(value: unknown): NormalizedHostGate | undefined {
  if (value === undefined) return undefined;

  let commandRaw: unknown;
  let timeoutRaw: unknown = undefined;
  let cwdRaw: unknown = undefined;
  let envRaw: unknown = undefined;
  let forceOnReplayRaw: unknown = undefined;
  if (typeof value === "string") {
    commandRaw = value;
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    commandRaw = obj.command;
    timeoutRaw = obj.timeoutMs;
    cwdRaw = obj.cwd;
    envRaw = obj.env;
    forceOnReplayRaw = obj.forceOnReplay;
    for (const k of Object.keys(obj)) {
      if (!ALLOWED_HOST_GATE_KEYS.has(k)) {
        throw new TypeError(
          `hostGate unknown field: ${k}; expected shape string | { command, timeoutMs?, cwd?, env?, forceOnReplay? }, got ${JSON.stringify(value)}`,
        );
      }
    }
  } else {
    throw new TypeError(
      `hostGate must be a string command or { command, timeoutMs?, cwd?, env?, forceOnReplay? }; got ${JSON.stringify(value)}`,
    );
  }

  if (typeof commandRaw !== "string") {
    throw new TypeError(
      `hostGate.command must be a string; got ${JSON.stringify(commandRaw)}`,
    );
  }
  const trimmed = commandRaw.trim();
  if (!trimmed) {
    throw new TypeError("hostGate must be a non-empty command (omit the option to skip)");
  }

  const out: NormalizedHostGate = { command: trimmed };
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
      throw new TypeError(
        `hostGate.timeoutMs must be a positive finite number; got ${JSON.stringify(timeoutRaw)}`,
      );
    }
    out.timeoutMs = Math.floor(timeoutRaw);
  }
  if (cwdRaw !== undefined) {
    if (typeof cwdRaw !== "string" || !cwdRaw.trim()) {
      throw new TypeError(
        `hostGate.cwd must be a non-empty absolute directory; got ${JSON.stringify(cwdRaw)}`,
      );
    }
    // 保留原文；realpath + 密封根在 bindHostGateToSealRoot / 执行前完成。
    out.cwd = cwdRaw.trim();
  }
  if (envRaw !== undefined) {
    out.env = normalizeHostGateEnv(envRaw);
  }
  if (forceOnReplayRaw !== undefined) {
    if (typeof forceOnReplayRaw !== "boolean") {
      throw new TypeError(
        `hostGate.forceOnReplay must be a boolean; got ${JSON.stringify(forceOnReplayRaw)}`,
      );
    }
    if (forceOnReplayRaw) out.forceOnReplay = true;
  }
  return out;
}

/**
 * 在已知密封根时解析 hostGate.cwd（若有）。返回新对象，不改入参。
 */
export function bindHostGateToSealRoot(
  gate: NormalizedHostGate,
  sealRoot: string,
): NormalizedHostGate {
  if (gate.cwd === undefined) return gate;
  return { ...gate, cwd: resolveHostGateCwd(gate.cwd, sealRoot) };
}

/**
 * UI 落盘用：command 原文按 grapheme 截断（约 60）。不含 env/cwd/timeout。
 * 可能含命令行密钥——与 `.log` 同级；调用方勿写空串冒充有门。
 */
export function hostGateSummaryForUi(command: string, maxGraphemes = 60): string {
  const Segmenter = Intl.Segmenter;
  const parts = Segmenter
    ? [...new Segmenter().segment(command)].map((entry) => entry.segment)
    : Array.from(command);
  if (parts.length <= maxGraphemes) return command;
  return `${parts.slice(0, Math.max(0, maxGraphemes - 1)).join("")}…`;
}

/**
 * 写入 journal 身份哈希的稳定形态。
 * 无显式 timeoutMs/cwd/env/forceOnReplay 时返回裸字符串；任一显式字段用对象。
 */
export function hostGateIdentity(gate: NormalizedHostGate): HostGateIdentity {
  const hasExtras =
    gate.timeoutMs !== undefined ||
    gate.cwd !== undefined ||
    gate.env !== undefined ||
    gate.forceOnReplay === true;
  if (!hasExtras) return gate.command;
  const id: {
    command: string;
    timeoutMs?: number;
    cwd?: string;
    env?: Record<string, string>;
    forceOnReplay?: boolean;
  } = { command: gate.command };
  if (gate.timeoutMs !== undefined) id.timeoutMs = gate.timeoutMs;
  if (gate.cwd !== undefined) id.cwd = gate.cwd;
  if (gate.env !== undefined) id.env = gate.env;
  if (gate.forceOnReplay === true) id.forceOnReplay = true;
  return id;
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
 * cwd 须为已解析的绝对目录（调用方负责：hostGate.cwd > 显式 cwd > worktree > baseCwd）。
 */
export async function runHostGateCommand(options: {
  command: string;
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}): Promise<HostGateOutcome> {
  const timeout = options.timeoutMs ?? DEFAULT_HOST_GATE_TIMEOUT_MS;
  const env = mergeHostGateEnv(options.env);
  try {
    const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", options.command], {
      cwd: options.cwd,
      timeout,
      maxBuffer: HOST_GATE_MAX_BUFFER_BYTES,
      env,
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
