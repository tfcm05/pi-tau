/**
 * P3 工具级沙箱（opt-in）：密封 TaskPolicy 下，bash/read/write/edit 的**执行体**可改走
 * 隔离子进程 / 容器，而不是宿主进程内直接跑。经 SDK 的 `operations` 缝接入
 * （`createCodingTools(cwd, { bash: { operations }, … })`），保留原工具的截断/渲染语义。
 *
 * - bash `subprocess`：独立进程组；env 走 allowlist（`buildOrchestratorChildEnv`，不带宿主密钥）；
 *   HOME/TMPDIR 指向一次性空目录；cwd 必须 realpath 落在 sealed readRoot∪writeRoot 内；
 *   超时/abort/输出超限杀整组；命令退出后清扫进程组（不留后台残留）。
 * - bash `container`：`docker run --network none --pull=never --cap-drop ALL --read-only`，
 *   仅挂 sealed 根（writeRoot rw / readRoot ro）。缺 docker / 缺本地镜像 → fail-closed，不降级。
 * - read/write/edit：宿主进程内 realpath 根约束 + O_NOFOLLOW 打开（挡 symlink 逃逸；
 *   词法 `pathUnderRoots` 看不到符号链接）。**不在子进程里执行**——这是约束，不是进程隔离。
 *
 * 硬上限（不写成已证明）：
 * - subprocess 模式没有 OS 级文件系统/网络隔离：同 uid 的命令仍能访问 cwd 之外的路径、发起网络；
 *   拦截靠 Path A/B 的词法判定 + 本文件的 cwd/env/HOME 约束。要真隔离用 container。
 * - container 挂载的是整根目录：根内的敏感文件（如 .env）在容器内仍可见，只靠词法闸拦。
 * - container 网络恒 none，比 net=public-http/allowlist 更严（无代理实现，不能精确放行）。
 * - realpath 校验与 open 之间存在目录级竞态（O_NOFOLLOW 只管最后一段）。
 * - 同一目录下 bash 与 fs 工具共享磁盘；沙箱不提供事务/回滚。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { access, mkdir, open } from "node:fs/promises";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { buildOrchestratorChildEnv, probeDockerAvailable } from "../workflow/process-sandbox.js";
import { emitPolicyDenied, type PolicySealBinding } from "./bind.js";
import { loadVerifiedSealedPolicy } from "./decide.js";
import { isSensitivePath } from "./enforce.js";
import type { PolicyDeniedEvent, TaskPolicy } from "./types.js";

export type ToolSandboxMode = "off" | "subprocess" | "container";
export type ActiveToolSandboxMode = Exclude<ToolSandboxMode, "off">;

/** 沙箱接管执行体的工具名；同名工具从别处注入即视为绕过。 */
export const SANDBOXED_TOOL_NAMES = ["bash", "read", "write", "edit"] as const;

const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_IMAGE = "node:20-bookworm-slim";

function modeError(message: string): WorkflowError {
  return new WorkflowError(`provable dispatch P3: ${message}`, WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
    recoverable: false,
  });
}

/**
 * `requested`（WorkflowAgent/AgentRun 选项）优先于环境变量 `DW_TOOL_SANDBOX`。
 * 未识别的值抛错：拼写错误静默当 off 就是降级。
 */
export function resolveToolSandboxMode(
  requested?: string,
  env: NodeJS.ProcessEnv = process.env,
): ToolSandboxMode {
  const raw = String(requested ?? env.DW_TOOL_SANDBOX ?? "off").trim().toLowerCase();
  if (raw === "" || raw === "off" || raw === "0" || raw === "false" || raw === "none") return "off";
  if (raw === "subprocess" || raw === "process" || raw === "fork") return "subprocess";
  if (raw === "container" || raw === "docker") return "container";
  throw modeError(`unknown tool sandbox mode "${raw}" (expected off|subprocess|container)`);
}

/** 注入的工具若与沙箱接管的名字重名，会盖掉沙箱版本 → 拒绝。 */
export function assertToolsDoNotShadowSandbox(
  tools: ReadonlyArray<{ name: string }> | undefined,
  source: string,
): void {
  for (const t of tools ?? []) {
    if ((SANDBOXED_TOOL_NAMES as readonly string[]).includes(t.name)) {
      throw modeError(
        `${source} provides tool "${t.name}" which would bypass the tool sandbox (fail-closed; remove it or disable DW_TOOL_SANDBOX)`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 上下文 + realpath 约束
// ---------------------------------------------------------------------------

export interface ToolSandboxContext {
  mode: ActiveToolSandboxMode;
  binding: PolicySealBinding;
  policy: TaskPolicy;
  /** realpath 后的根。 */
  readRoots: string[];
  writeRoots: string[];
  image: string;
  maxOutputBytes: number;
}

/** 解析到最近存在祖先的 realpath，再拼回不存在的尾段（写新文件用）。 */
export function realpathLoose(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
}

function underAny(real: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (real === root) return true;
    const rel = relative(root, real);
    if (rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return true;
  }
  return false;
}

export function createToolSandboxContext(options: {
  mode: ActiveToolSandboxMode;
  binding: PolicySealBinding;
  image?: string;
  maxOutputBytes?: number;
}): ToolSandboxContext {
  const loaded = loadVerifiedSealedPolicy(options.binding, "tool-sandbox");
  if (!loaded.ok) throw modeError(loaded.reason);
  const policy = loaded.sealed.policy;
  const base = options.binding.cwd;
  const toReal = (r: string) => realpathLoose(isAbsolute(r) ? normalize(r) : resolve(base, r));
  return {
    mode: options.mode,
    binding: options.binding,
    policy,
    readRoots: policy.fs.readRoot.map(toReal),
    writeRoots: policy.fs.writeRoot.map(toReal),
    image:
      options.image ??
      process.env.DW_TOOL_DOCKER_IMAGE ??
      process.env.DW_ORCHESTRATOR_DOCKER_IMAGE ??
      DEFAULT_IMAGE,
    maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
  };
}

function deny(ctx: ToolSandboxContext, toolName: string, reason: string): never {
  const event: PolicyDeniedEvent = {
    type: "policy.denied",
    capsuleId: ctx.binding.capsuleId,
    taskKey: ctx.binding.taskKey,
    cardId: ctx.binding.cardId,
    reason: `tool-sandbox: ${reason}`,
    toolName,
    at: new Date().toISOString(),
  };
  emitPolicyDenied(event);
  throw new Error(`policy.denied [${ctx.binding.cardId}]: tool-sandbox: ${reason}`);
}

function confine(
  ctx: ToolSandboxContext,
  toolName: string,
  p: string,
  roots: readonly string[],
  label: "readRoot" | "writeRoot" | "cwd",
): string {
  const abs = isAbsolute(p) ? normalize(p) : resolve(ctx.binding.cwd, p);
  let real: string;
  try {
    real = realpathLoose(abs);
  } catch (error) {
    return deny(ctx, toolName, `cannot resolve ${abs} (${error instanceof Error ? error.message : error})`);
  }
  if (isSensitivePath(abs, ctx.binding.cwd) || isSensitivePath(real, ctx.binding.cwd)) {
    return deny(ctx, toolName, `sensitive path (${real})`);
  }
  if (!underAny(real, roots)) {
    return deny(ctx, toolName, `realpath outside ${label} (${real})`);
  }
  return real;
}

// ---------------------------------------------------------------------------
// read / write / edit：realpath 约束 + O_NOFOLLOW
// ---------------------------------------------------------------------------

async function readNoFollow(real: string): Promise<Buffer> {
  const fh = await open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

async function writeNoFollow(real: string, content: string): Promise<void> {
  const fh = await open(
    real,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW,
    0o666,
  );
  try {
    await fh.writeFile(content, "utf8");
  } finally {
    await fh.close();
  }
}

export function createConfinedReadOperations(ctx: ToolSandboxContext): ReadOperations {
  const roots = [...ctx.readRoots, ...ctx.writeRoots];
  return {
    readFile: async (p) => readNoFollow(confine(ctx, "read", p, roots, "readRoot")),
    access: async (p) => access(confine(ctx, "read", p, roots, "readRoot"), fsConstants.R_OK),
  };
}

export function createConfinedWriteOperations(ctx: ToolSandboxContext): WriteOperations {
  return {
    writeFile: async (p, content) => writeNoFollow(confine(ctx, "write", p, ctx.writeRoots, "writeRoot"), content),
    mkdir: async (dir) => {
      await mkdir(confine(ctx, "write", dir, ctx.writeRoots, "writeRoot"), { recursive: true });
    },
  };
}

export function createConfinedEditOperations(ctx: ToolSandboxContext): EditOperations {
  return {
    readFile: async (p) => readNoFollow(confine(ctx, "edit", p, ctx.writeRoots, "writeRoot")),
    writeFile: async (p, content) => writeNoFollow(confine(ctx, "edit", p, ctx.writeRoots, "writeRoot"), content),
    access: async (p) =>
      access(confine(ctx, "edit", p, ctx.writeRoots, "writeRoot"), fsConstants.R_OK | fsConstants.W_OK),
  };
}

// ---------------------------------------------------------------------------
// bash：子进程 / 容器
// ---------------------------------------------------------------------------

export type SpawnFn = (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;

export interface SandboxedBashDeps {
  spawn?: SpawnFn;
  shell?: string;
}

function killGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal) return 128 + (osConstants.signals[signal] ?? 0);
  return 1;
}

/** 容器内 shell 参数（纯函数，便于断言）。 */
export function buildToolContainerArgs(options: {
  ctx: ToolSandboxContext;
  cwd: string;
  command: string;
  name: string;
  uid?: number;
  gid?: number;
}): string[] {
  const { ctx } = options;
  const args = [
    "run",
    "--rm",
    "--name",
    options.name,
    "--network",
    "none",
    "--pull=never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=256m",
  ];
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const gid = options.gid ?? (typeof process.getgid === "function" ? process.getgid() : undefined);
  if (uid !== undefined && gid !== undefined) args.push("--user", `${uid}:${gid}`);

  const mounted = new Set<string>();
  for (const root of ctx.writeRoots) {
    if (mounted.has(root)) continue;
    mounted.add(root);
    args.push("-v", `${root}:${root}:rw`);
  }
  for (const root of ctx.readRoots) {
    if (mounted.has(root) || underAny(root, ctx.writeRoots)) continue;
    mounted.add(root);
    args.push("-v", `${root}:${root}:ro`);
  }
  args.push(
    "-w",
    options.cwd,
    "-e",
    "HOME=/tmp",
    "-e",
    "TMPDIR=/tmp",
    "-e",
    "PATH=/usr/local/bin:/usr/bin:/bin",
    ctx.image,
    "bash",
    "-c",
    options.command,
  );
  return args;
}

export function createSandboxedBashOperations(
  ctx: ToolSandboxContext,
  deps: SandboxedBashDeps = {},
): BashOperations {
  const spawnFn: SpawnFn = deps.spawn ?? (nodeSpawn as unknown as SpawnFn);
  return {
    exec: async (command, cwd, { onData, signal, timeout }) => {
      if (signal?.aborted) throw new Error("aborted");
      let timeoutMs: number | undefined;
      if (timeout !== undefined) {
        if (!Number.isFinite(timeout) || timeout <= 0) {
          throw new Error("Invalid timeout: must be a finite number of seconds");
        }
        timeoutMs = timeout * 1000;
      }
      const roots = [...ctx.readRoots, ...ctx.writeRoots];
      const realCwd = confine(ctx, "bash", cwd, roots, "cwd");

      // 重新验证密封（执行期）：漂移则不跑。
      const reloaded = loadVerifiedSealedPolicy(ctx.binding, "tool-sandbox");
      if (!reloaded.ok) deny(ctx, "bash", reloaded.reason);

      const sandboxHome = mkdtempSync(join(tmpdir(), "dw-tool-home-"));
      const containerName = `dw-tool-${randomUUID()}`;
      let child: ChildProcess;
      try {
        if (ctx.mode === "container") {
          child = spawnFn(
            "docker",
            buildToolContainerArgs({ ctx, cwd: realCwd, command, name: containerName }),
            {
              env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
              stdio: ["ignore", "pipe", "pipe"],
              detached: true,
            },
          );
        } else {
          const shell = deps.shell ?? (existsSync("/bin/bash") ? "/bin/bash" : "bash");
          child = spawnFn(shell, ["-c", command], {
            cwd: realCwd,
            env: {
              ...buildOrchestratorChildEnv(process.env),
              HOME: sandboxHome,
              TMPDIR: sandboxHome,
              PWD: realCwd,
            },
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
        }
      } catch (error) {
        rmSync(sandboxHome, { recursive: true, force: true });
        throw error;
      }

      const stop = () => {
        if (ctx.mode === "container") {
          try {
            spawnFn("docker", ["kill", containerName], { stdio: "ignore", env: { PATH: process.env.PATH ?? "" } });
          } catch {
            // best effort
          }
        }
        killGroup(child);
      };

      let total = 0;
      let overflow = false;
      let timedOut = false;
      const handle = (chunk: Buffer) => {
        total += chunk.length;
        if (total > ctx.maxOutputBytes) {
          if (!overflow) {
            overflow = true;
            stop();
          }
          return;
        }
        onData(chunk);
      };
      child.stdout?.on("data", handle);
      child.stderr?.on("data", handle);

      const onAbort = () => stop();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              stop();
            }, timeoutMs)
          : undefined;

      try {
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveRun, rejectRun) => {
            child.once("error", rejectRun);
            child.once("close", (code, sig) => resolveRun({ code, signal: sig }));
          },
        );
        // 清扫：命令退出后不留进程组里的后台残留。
        if (ctx.mode === "subprocess") killGroup(child);
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${timeout}`);
        if (overflow) throw new Error(`tool-sandbox: output exceeded ${ctx.maxOutputBytes} bytes (killed)`);
        return { exitCode: exitCodeOf(result.code, result.signal) };
      } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        rmSync(sandboxHome, { recursive: true, force: true });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

/** `createCodingTools(cwd, options)` 的 options 片段。 */
export function buildSandboxCodingToolOptions(
  ctx: ToolSandboxContext,
  deps?: SandboxedBashDeps,
): {
  bash: { operations: BashOperations };
  read: { operations: ReadOperations };
  write: { operations: WriteOperations };
  edit: { operations: EditOperations };
} {
  return {
    bash: { operations: createSandboxedBashOperations(ctx, deps) },
    read: { operations: createConfinedReadOperations(ctx) },
    write: { operations: createConfinedWriteOperations(ctx) },
    edit: { operations: createConfinedEditOperations(ctx) },
  };
}

export interface ToolSandboxReadyDeps {
  probeDocker?: () => Promise<{ available: boolean; detail: string }>;
  imageExists?: (image: string) => Promise<boolean>;
}

async function dockerImageExists(image: string): Promise<boolean> {
  return await new Promise((resolveProbe) => {
    const child = nodeSpawn("docker", ["image", "inspect", image], {
      stdio: "ignore",
      env: { PATH: process.env.PATH ?? "" },
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe(false);
    }, 5000);
    child.on("error", () => {
      clearTimeout(timer);
      resolveProbe(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveProbe(code === 0);
    });
  });
}

/** 启动前断言；不满足一律抛错（不降级为宿主直跑）。 */
export async function assertToolSandboxReady(
  mode: ActiveToolSandboxMode,
  options: { image?: string; shell?: string } = {},
  deps: ToolSandboxReadyDeps = {},
): Promise<void> {
  if (mode === "subprocess") {
    const shell = options.shell ?? "/bin/bash";
    if (!existsSync(shell) && !existsSync("/usr/bin/bash")) {
      throw modeError(`tool sandbox subprocess needs a bash binary (${shell} missing). Refusing silent downgrade.`);
    }
    return;
  }
  const docker = await (deps.probeDocker ?? (() => probeDockerAvailable()))();
  if (!docker.available) {
    throw modeError(
      `DW_TOOL_SANDBOX=container but docker unavailable (${docker.detail}). Refusing silent downgrade to host execution.`,
    );
  }
  const image =
    options.image ?? process.env.DW_TOOL_DOCKER_IMAGE ?? process.env.DW_ORCHESTRATOR_DOCKER_IMAGE ?? DEFAULT_IMAGE;
  const exists = await (deps.imageExists ?? dockerImageExists)(image);
  if (!exists) {
    throw modeError(`tool sandbox image "${image}" not present locally (docker run uses --pull=never). Refusing silent pull/downgrade.`);
  }
}
