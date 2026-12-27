/**
 * `agent({ hostGate })` 在子代理成功返回后、提交检查点前运行结果验证命令。
 * 受管路径只接受可验证的容器执行；低层未受管 API 保留宿主命令执行。
 *
 * 它与质量辅助函数 `gate(thunk, validator)`（基于模型与校验的循环）不同：这里是不涉及
 * 模型的本地校验，因此命名使用 `hostGate` 以避免混淆。
 *
 * journal 回放命中时默认不重跑命令；对象设置 `forceOnReplay: true` 时重新执行，失败则
 * 返回 HOST_GATE_FAILED，不使用缓存结果。没有显式 timeout、cwd、env、forceOnReplay 时，
 * 身份就是命令字符串；存在显式字段时以对象参与哈希。
 */
import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";
import { isSensitivePath } from "../../sandbox/sensitive-path.js";
import { isSensitiveEnvKey } from "../script/process-sandbox.js";
import {
  assertToolSandboxReady,
  createSandboxedBashOperations,
  createToolSandboxContext,
  type SandboxBoundary,
} from "../../sandbox/tool-sandbox.js";

const execFileAsync = promisify(execFile);

/** 默认超时，取自本地 lint 与测试的常见上限；设置过长会长期占用槽位。 */
export const DEFAULT_HOST_GATE_TIMEOUT_MS = 120_000;

/**
 * 写入 WorkflowError.details 或返回值时，stdout 与 stderr 各自的字节上限。
 * 该值只用于截断结果，不能用作 execFile 的 `maxBuffer`。
 */
export const HOST_GATE_MAX_OUTPUT_BYTES = 8 * 1024;

/**
 * execFile 的管道缓冲上限。必须远大于 {@link HOST_GATE_MAX_OUTPUT_BYTES}，否则输出量大
 * 但执行成功的 lint 或 test 会被 Node 判定为 ERR_CHILD_PROCESS_STDIO_MAXBUFFER。
 */
export const HOST_GATE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/** 归一化后的宿主门：命令必有；可选字段仅在调用点显式给出时保留。 */
export interface NormalizedHostGate {
  command: string;
  /** 毫秒；省略则 {@link DEFAULT_HOST_GATE_TIMEOUT_MS}。 */
  timeoutMs?: number;
  /** 经 realpath 解析后的绝对目录，已相对运行根校验。 */
  cwd?: string;
  /** 按 key 排序的覆盖表，只含非敏感键，保证哈希稳定。 */
  env?: Record<string, string>;
  /**
   * journal 回放命中时仍然执行门命令，默认跳过。当依赖或环境会变化、不能只依赖旧结果
   * 时开启。
   */
  forceOnReplay?: boolean;
}

/** 参与 journal 的身份：没有可选字段时是裸字符串，否则是只含已设置字段的对象。 */
export type HostGateIdentity = string | NormalizedHostGate;

const ALLOWED_HOST_GATE_KEYS = new Set(["command", "timeoutMs", "cwd", "env", "forceOnReplay"]);

function isInsideRunRoot(runRoot: string, candidate: string): boolean {
  if (candidate === runRoot) return true;
  const rel = relative(runRoot, candidate);
  return Boolean(rel) && !isAbsolute(rel) && !rel.split(/[\\/]/).some((s) => !s || s === "..");
}

/**
 * 校验 hostGate.cwd：必须是绝对路径、存在的目录，realpath 落在运行根内，且不是敏感
 * 路径。`runRoot` 为运行 baseCwd，已做 realpath。
 */
export function resolveHostGateCwd(cwd: string, runRoot: string): string {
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
  let rootReal: string;
  try {
    rootReal = realpathSync(runRoot);
  } catch {
    rootReal = runRoot;
  }
  if (!isInsideRunRoot(rootReal, resolved)) {
    throw new TypeError(
      `hostGate.cwd must be inside the run root ${JSON.stringify(rootReal)}; got ${JSON.stringify(resolved)}`,
    );
  }
  if (isSensitivePath(resolved, rootReal)) {
    throw new TypeError(
      `hostGate.cwd must not be a sensitive path: ${JSON.stringify(resolved)}`,
    );
  }
  return resolved;
}

/**
 * 校验并归一化 `env` 覆盖表：只接受字符串键值，拒绝敏感键名，并按 key 排序以保证哈希
 * 稳定。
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

/** 合并宿主 env 与已校验的覆盖表。敏感键无法由覆盖写入。 */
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
 * 校验并归一化调用点传入的 `hostGate`：
 * - `undefined`：跳过。
 * - 字符串，或 `{ command, timeoutMs?, cwd?, env? }`：归一化后返回。
 * - 空串、仅空白或缺少 command：抛出 TypeError。省略选项即可，不能传空命令。
 * - cwd 若给出：必须是非空字符串；realpath 与运行根校验在绑定 runRoot 时进行。
 * - env 若给出：见 {@link normalizeHostGateEnv}。
 * - timeoutMs 若给出：必须是正有限整数，否则抛出 TypeError。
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
    // 保留原文；realpath + 运行根在 bindHostGateToRoot / 执行前完成。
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
 * 已知运行根时解析 hostGate.cwd。返回新对象，不修改入参。
 */
export function bindHostGateToRoot(
  gate: NormalizedHostGate,
  runRoot: string,
): NormalizedHostGate {
  if (gate.cwd === undefined) return gate;
  return { ...gate, cwd: resolveHostGateCwd(gate.cwd, runRoot) };
}

/**
 * 生成供 UI 展示的摘要：command 原文按字素截断（约 60 个），不含 env、cwd、timeout。
 * 摘要可能包含命令行里的密钥，敏感级别与 `.log` 相同。调用方不要用空串表示「有门」。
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
 * 写入 journal 身份哈希的稳定形态。没有显式 timeoutMs、cwd、env、forceOnReplay 时返回
 * 裸字符串；存在任一显式字段时返回对象。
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
  /** 没有进程可退出时的底层 spawn 或 exec 错误信息。 */
  spawnError?: string;
}

export type HostGateOutcome = HostGateSuccess | HostGateFailure;

/**
 * 在容器里跑结果验证命令——与子代理工具同一条受限路径，绝不回落宿主执行。
 * `image` 是宿主选定的后端镜像；边界由调用方给出（调用它的工作区根）。
 */
export async function prepareBoundHostGate(
  gate: NormalizedHostGate,
  options: { image: string; boundary: SandboxBoundary },
  signal: AbortSignal,
) {
  if (gate.env !== undefined || gate.cwd !== undefined) {
    throw new Error("Host Gate runs in the call workspace with no host env overrides");
  }
  const ctx = createToolSandboxContext({
    mode: "container",
    boundary: options.boundary,
    image: options.image,
    maxOutputBytes: HOST_GATE_MAX_BUFFER_BYTES,
  });
  await assertToolSandboxReady("container", { image: options.image });
  const operations = createSandboxedBashOperations(ctx);
  return async (): Promise<HostGateOutcome> => {
    options.boundary.checkCurrent?.();
    signal.throwIfAborted();
    let stdout = ""; // The Bash operations API provides combined output.
    try {
      const { exitCode } = await operations.exec(gate.command, options.boundary.cwd, {
        signal, timeout: (gate.timeoutMs ?? DEFAULT_HOST_GATE_TIMEOUT_MS) / 1000,
        onData: (chunk) => { if (stdout.length <= HOST_GATE_MAX_OUTPUT_BYTES) stdout = clip(stdout + String(chunk)); },
      });
      return exitCode === 0 ? { ok: true, status: 0, stdout, stderr: "" }
        : { ok: false, status: exitCode, stdout, stderr: "" };
    } catch (error) {
      return { ok: false, status: null, stdout, stderr: "", spawnError: error instanceof Error ? error.message : String(error) };
    }
  };
}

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
 * 在宿主上通过 `/bin/sh -c` 执行 `command`。cwd 必须是已解析的绝对目录，由调用方按
 * hostGate.cwd、显式 cwd、worktree、baseCwd 的优先级确定。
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
    // Node execFile 的失败形态：超时表现为 killed 与 signal 均已设置；非零退出时 code 为数字
    // 退出码；管道超限时报 ERR_CHILD_PROCESS_STDIO_MAXBUFFER；启动失败时 code 为字符串
    // （例如 ENOENT）。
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
