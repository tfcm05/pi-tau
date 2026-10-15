/**
 * P3 工具级沙箱（opt-in）：密封 TaskPolicy 下，bash/read/write/edit 的**执行体**可改走
 * 受限子进程 / 容器，而不是宿主进程内直接跑。经 SDK 的 `operations` 接缝接入
 * （`createCodingTools(cwd, { bash: { operations }, … })`），保留原工具的截断/渲染语义。
 *
 * - bash `subprocess`：**受限 env 的子进程，不是隔离边界**。独立进程组；env 走 allowlist
 *   （`buildOrchestratorChildEnv`，不带宿主密钥）；HOME/TMPDIR 指向一次性空目录；cwd 必须 realpath
 *   落在 sealed readRoot∪writeRoot 内；超时/abort/输出超限杀整组；缺省有限 wall timeout。
 *   命令 `exit` 后给 stdio 短 grace，再尽力清扫同进程组并销毁管道（所以 `cmd &` 不会拖住 exec）。
 * - bash `container`：`docker run --network none --pull=never --cap-drop ALL --read-only`，
 *   仅挂 sealed 根（writeRoot rw / readRoot ro），`.git` / `.husky` / `.githooks` 叠只读。
 *   缺 docker / 缺本地镜像 / 根路径不合格 → fail-closed，不降级。
 * - read/write/edit：宿主进程内 realpath 根约束 + O_NOFOLLOW|O_NONBLOCK 打开 + 常规文件检查
 *   （挡 symlink 逃逸、FIFO 挂起）；写/编辑额外拒 `nlink>1`（硬链接写穿）。
 *   **不在子进程里执行**——这是约束，不是进程隔离。
 *
 * 已知上限（以下均未证明）：
 * - subprocess 没有 OS 级文件系统/网络隔离：同 uid 的命令仍能访问 cwd 之外的路径、发起网络；
 *   拦截靠 Path A/B 的词法判定 + 本文件的 cwd/env/HOME 约束。需要更强的隔离请选 container，但它也有下面列出的缺口，而且还没有在真实 docker 上验证过。
 * - subprocess 清扫只覆盖**同进程组**：`setsid` / `setsid -f` / 双 fork 脱离的后台进程会存活
 *   （我们只销毁自己这端的管道，不再等它）。要杜绝残留，只能靠 container / cgroup（container 路径尚未实机验证）。
 * - container 把 writeRoot 以 rw 挂进去：容器内命令的写入**会落到宿主磁盘**。即使 `.git`、
 *   `.husky`、`.githooks` 叠了只读，仍可写 `package.json` scripts、`Makefile`、`.vscode`、
 *   `.envrc`、CI 配置等宿主之后会执行的文件；`.env` 等根内敏感文件在容器内也可见。
 *   容器隔离的是 env / 网络 / 根以外的宿主路径，不是「容器内写入对宿主无副作用」。
 *   `.git` 叠只读意味着容器内 `git commit` 等写操作会失败。
 * - container 网络一律是 none；TaskPolicy 写了 public-http/allowlist 也放不开（无代理实现），实际比策略更严。
 *   DOCKER_HOST 指向远端 daemon 时，`-v` 路径按远端主机解析。
 * - container 路径目前只测过 docker 参数和注入的 spawn，**没有在真实 docker 上跑过**。
 * - container 的只读叠加只覆盖 rw 根下**已存在**的一级 `.git` / `.husky` / `.githooks`：嵌套仓库
 *   （`sub/.git`、submodule）、`node_modules/.husky`、以及容器内之后新建的 `.git`（如 `git init`
 *   写出 `.git/config` 的 fsmonitor/sshCommand）都不在保护内。
 * - container 根黑名单只做**精确匹配**（`/`、`/etc`、`/usr`、`/home`、tmpdir、HOME 及其祖先等）：
 *   `/etc/ssh`、`/var/lib`、`$HOME/.ssh` 这类更深的路径仍可被 rw 挂入。根来自已密封的 TaskPolicy，
 *   这是纵深防御，不是对敏感目录的完整拦截。
 * - 沙箱模式下保留的宿主构造期基础工具（如 grep/find/ls）仍在宿主进程内执行，**不**受本文件的
 *   realpath / O_NOFOLLOW 约束，只靠 Path B 的词法判定（symlink 可越根）。
 * - exit 后超过 grace（250ms）才产生的后台输出会丢（管道已销毁）。
 * - 调用方给的 timeout 不受 defaultTimeoutSec 约束（它只是缺省）；超大值会被钳到 setTimeout 上限。
 * - baseToolsOverride 不在本模块范围；pi SDK 1.2.0 不转发它（见 tool-surface.ts）。
 * - realpath 校验与 open 之间存在目录级竞态（O_NOFOLLOW 只管最后一段）。
 * - 读不拒 `nlink>1`（pnpm 等硬链接依赖树会误伤）；硬链接读可读到同盘根外文件内容。
 * - 同一目录下 bash 与 fs 工具共享磁盘；沙箱不提供事务/回滚。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { access, mkdir, open } from "node:fs/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { buildOrchestratorChildEnv, dockerClientEnv, probeDockerAvailable } from "../workflow/process-sandbox.js";
import { emitPolicyDenied, type PolicySealBinding } from "./bind.js";
import { loadVerifiedSealedPolicy } from "./decide.js";
import { isSensitivePath } from "./enforce.js";
import type { PolicyDeniedEvent, TaskPolicy } from "./types.js";

export type ToolSandboxMode = "off" | "subprocess" | "container";
export type ActiveToolSandboxMode = Exclude<ToolSandboxMode, "off">;

/** 沙箱接管执行体的工具名；同名工具从别处注入即视为绕过。 */
export const SANDBOXED_TOOL_NAMES = ["bash", "read", "write", "edit"] as const;

const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** 调用方没给 timeout 时的 wall 上限（SDK 工具本身无默认超时；沙箱不允许无限挂）。 */
const DEFAULT_WALL_TIMEOUT_SEC = 600;
/** setTimeout 延迟上限（2^31-1 ms）；更大的值会被 Node 截成 1ms 而立即超时。 */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** 命令 exit 后等 stdio 排空的时间；之后清扫进程组并销毁管道。 */
const EXIT_STDIO_GRACE_MS = 250;
/** 容器内叠只读的宿主可执行目录（root 下一级）。 */
const PROTECTED_ENTRIES = [".git", ".husky", ".githooks"] as const;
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

/** L4：`sessionOptions.baseToolsOverride` 的键若与沙箱接管的名字重名 → 拒（会替换沙箱版）。 */
export function assertBaseOverrideDoesNotShadowSandbox(override: Record<string, unknown> | undefined): void {
  assertToolsDoNotShadowSandbox(
    Object.keys(override ?? {}).map((name) => ({ name })),
    "session.baseToolsOverride",
  );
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
  /** 调用方未给 timeout 时的上限（秒）。 */
  defaultTimeoutSec: number;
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
  defaultTimeoutSec?: number;
}): ToolSandboxContext {
  const loaded = loadVerifiedSealedPolicy(options.binding, "tool-sandbox");
  if (!loaded.ok) throw modeError(loaded.reason);
  const policy = loaded.sealed.policy;
  const base = options.binding.cwd;
  const toReal = (r: string) => realpathLoose(isAbsolute(r) ? normalize(r) : resolve(base, r));
  const ctx: ToolSandboxContext = {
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
    defaultTimeoutSec: options.defaultTimeoutSec ?? DEFAULT_WALL_TIMEOUT_SEC,
  };
  // 容器模式：根路径不合格就在装配期失败，而不是等到第一次 exec。
  if (ctx.mode === "container") computeContainerMounts(ctx);
  return ctx;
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

async function readNoFollow(ctx: ToolSandboxContext, toolName: string, real: string): Promise<Buffer> {
  // O_NONBLOCK：FIFO 不会把宿主线程挂在 open 上；随后 fstat 拒非常规文件。
  const fh = await open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) deny(ctx, toolName, `not a regular file (${real})`);
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

async function writeNoFollow(ctx: ToolSandboxContext, toolName: string, real: string, content: string): Promise<void> {
  // 先不带 O_TRUNC：fstat 通过（常规文件、nlink==1）后再截断，避免硬链接写穿前就清空外部文件。
  const fh = await open(
    real,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    0o666,
  );
  try {
    const st = await fh.stat();
    if (!st.isFile()) deny(ctx, toolName, `not a regular file (${real})`);
    if (st.nlink > 1) deny(ctx, toolName, `write target has multiple hard links (${real})`);
    await fh.truncate(0);
    await fh.writeFile(content, "utf8");
  } finally {
    await fh.close();
  }
}

export function createConfinedReadOperations(ctx: ToolSandboxContext): ReadOperations {
  const roots = [...ctx.readRoots, ...ctx.writeRoots];
  return {
    readFile: async (p) => readNoFollow(ctx, "read", confine(ctx, "read", p, roots, "readRoot")),
    access: async (p) => access(confine(ctx, "read", p, roots, "readRoot"), fsConstants.R_OK),
  };
}

export function createConfinedWriteOperations(ctx: ToolSandboxContext): WriteOperations {
  return {
    writeFile: async (p, content) =>
      writeNoFollow(ctx, "write", confine(ctx, "write", p, ctx.writeRoots, "writeRoot"), content),
    mkdir: async (dir) => {
      await mkdir(confine(ctx, "write", dir, ctx.writeRoots, "writeRoot"), { recursive: true });
    },
  };
}

export function createConfinedEditOperations(ctx: ToolSandboxContext): EditOperations {
  return {
    readFile: async (p) => readNoFollow(ctx, "edit", confine(ctx, "edit", p, ctx.writeRoots, "writeRoot")),
    writeFile: async (p, content) =>
      writeNoFollow(ctx, "edit", confine(ctx, "edit", p, ctx.writeRoots, "writeRoot"), content),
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

const WIDE_MOUNT_ROOTS = new Set([
  "/", "/bin", "/boot", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/opt",
  "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/usr", "/var",
]);

export interface ContainerMount {
  src: string;
  dst: string;
  mode: "rw" | "ro";
}

function assertMountRoot(root: string): void {
  // `-v src:dst:mode` 以 `:` 分段、以 `,` 分选项；换行/NUL/引号不可能是合法工作目录。
  if (!isAbsolute(root) || /[:,\0\r\n"]/.test(root)) {
    throw modeError(`container mount root not allowed (must be absolute without ':' ',' quotes/newlines): ${JSON.stringify(root)}`);
  }
  if (WIDE_MOUNT_ROOTS.has(root)) {
    throw modeError(`container mount root too broad: ${root}`);
  }
  const tmp = (() => {
    try {
      return realpathSync(tmpdir());
    } catch {
      return tmpdir();
    }
  })();
  if (root === tmp) throw modeError(`container mount root too broad: ${root}`);
  let home: string | undefined;
  try {
    home = realpathSync(homedir());
  } catch {
    home = undefined;
  }
  if (home && (root === home || home.startsWith(`${root}${sep}`))) {
    throw modeError(`container mount root would expose HOME (${root})`);
  }
}

/** 校验根并算出 -v 列表：writeRoot rw、readRoot ro、宿主可执行目录叠 ro。不合格即抛（fail-closed）。 */
export function computeContainerMounts(ctx: ToolSandboxContext): ContainerMount[] {
  const mounts: ContainerMount[] = [];
  const seen = new Set<string>();
  for (const root of ctx.writeRoots) {
    assertMountRoot(root);
    if (seen.has(root)) continue;
    seen.add(root);
    mounts.push({ src: root, dst: root, mode: "rw" });
  }
  for (const root of ctx.readRoots) {
    assertMountRoot(root);
    if (seen.has(root) || underAny(root, ctx.writeRoots)) continue;
    seen.add(root);
    mounts.push({ src: root, dst: root, mode: "ro" });
  }
  // 只对 rw 根叠加：容器内改这些会在宿主下次 git/husky 运行时变成宿主侧执行。
  for (const root of ctx.writeRoots) {
    for (const entry of PROTECTED_ENTRIES) {
      const p = join(root, entry);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        throw modeError(`container: protected entry is a symlink (${p}); refusing to mount`);
      }
      assertMountRoot(p);
      mounts.push({ src: p, dst: p, mode: "ro" });
    }
  }
  return mounts;
}

/** 容器内 shell 参数（便于断言）。根不合格抛错。 */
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

  for (const m of computeContainerMounts(ctx)) args.push("-v", `${m.src}:${m.dst}:${m.mode}`);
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
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      // 没给 timeout 也要有限上限（SDK 工具默认无超时；沙箱不允许无限挂）。
      const effectiveTimeoutSec = timeout ?? ctx.defaultTimeoutSec;
      const timeoutMs = Math.min(effectiveTimeoutSec * 1000, MAX_TIMER_MS);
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
              env: dockerClientEnv(),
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
            spawnFn("docker", ["kill", containerName], { stdio: "ignore", env: dockerClientEnv() });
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
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);

      try {
        // 以 `exit` 为准而非 `close`：`cmd &` 会让后台进程攥着 stdout，`close` 迟迟不来。
        // exit 后给 stdio 短 grace 排空，之后清扫同进程组并销毁管道。
        // 清扫只覆盖同进程组：setsid/双 fork 脱离者存活（见文件头硬上限）。
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveRun, rejectRun) => {
            let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
            let settled = false;
            let outEnded = !child.stdout;
            let errEnded = !child.stderr;
            let graceTimer: NodeJS.Timeout | undefined;
            const finish = () => {
              if (settled || !exited) return;
              settled = true;
              if (graceTimer) clearTimeout(graceTimer);
              if (ctx.mode === "subprocess") killGroup(child);
              child.stdout?.destroy?.();
              child.stderr?.destroy?.();
              resolveRun(exited);
            };
            child.once("error", (err) => {
              if (settled) return;
              settled = true;
              if (graceTimer) clearTimeout(graceTimer);
              rejectRun(err);
            });
            child.stdout?.once("end", () => {
              outEnded = true;
              if (exited && errEnded) finish();
            });
            child.stderr?.once("end", () => {
              errEnded = true;
              if (exited && outEnded) finish();
            });
            child.once("exit", (code, sig) => {
              exited = { code, signal: sig };
              if (outEnded && errEnded) finish();
              else graceTimer = setTimeout(finish, EXIT_STDIO_GRACE_MS);
            });
          },
        );
        if (signal?.aborted) throw new Error("aborted");
        if (timedOut) throw new Error(`timeout:${effectiveTimeoutSec}`);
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
      env: dockerClientEnv(),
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
