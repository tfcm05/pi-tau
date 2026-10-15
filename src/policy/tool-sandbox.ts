/**
 * P3 工具级沙箱（opt-in）：密封 TaskPolicy 下，bash/read/write/edit 的**执行体**可改走
 * 受限子进程 / 容器，而不是宿主进程内直接跑。经 SDK 的 `operations` 接缝接入
 * （`createCodingTools(cwd, { bash: { operations }, … })`），保留原工具的截断/渲染语义。
 *
 * - bash `subprocess`：**受限 env 的子进程，不是隔离边界**。独立进程组；env 走 allowlist
 *   （`buildOrchestratorChildEnv`，不带宿主密钥）；HOME/TMPDIR 指向一次性空目录；cwd 必须 realpath
 *   落在 sealed readRoot∪writeRoot 内；超时/中止/输出超限杀整组；缺省有限 wall timeout。
 *   命令 `exit` 后给 stdio 短 grace，再尽力清扫同进程组并销毁管道（所以 `cmd &` 不会拖住 exec）。
 * - bash `container`：`docker create` + `docker start -a`，旗标 `--network none --pull=never --cap-drop ALL --read-only
 *   --security-opt no-new-privileges --pids-limit/--memory/--cpus --ipc none --user <host uid:gid>`，
 *   `--entrypoint bash`（带 ENTRYPOINT 的镜像也直接跑 `bash -c`；启动前的 `bash -c true` 探测用同一组旗标），
 *   并带 `--label dw-tool-sandbox=<id>`。仅用 `--mount type=bind` 挂 sealed 根（writeRoot rw / readRoot ro；源目录不存在时
 *   docker 报错，而不是由 rootful daemon 以 root 建出目录；装配期先校验根已存在且是目录），
 *   rw 根下（含嵌套，深度≤6）的 `.git` / `.husky` / `.githooks` 叠只读。
 *   缺 docker / 缺本地镜像 / 镜像跑不了 `bash -c true` / 根路径不合格 → fail-closed，不降级。
 *   停止与收尾：`docker create` 先 await 到结束（在 create 120s 内完成的前提下避免出现「CLI 被杀、daemon 随后才建出容器」的 `Created` 孤儿），
 *   再 `start -a`；超时/中止/输出超限按 `--name` `docker kill`，exec 返回前再对该名字做收尾扫荡
 *   （`docker container inspect` → `rm -f`，短退避重试，上限 10s；超过上限仍存在或 daemon 连不上则放弃重试、不抛，
 *   但对该容器名 `console.warn` 一次，此时可能残留容器）。启动前探测超时的收尾上限是 5s。
 *   create 阶段不可中断：timeout/abort 要等 `docker create`（及叠加扫描）结束才生效，`timeout` 不等于 exec 的最大耗时；
 *   create 自身上限 120s，超时杀 CLI 后 daemon 仍可能建出 `Created` 孤儿；宿主进程被强杀时运行中的容器会残留
 *   （容器内无 wall-clock 上限）。`--label` 只用于观测，没有按标签的清扫。
 * - read/write/edit：宿主进程内 realpath 根约束 + O_NOFOLLOW|O_NONBLOCK 打开 + 常规文件检查
 *   （挡 symlink 逃逸、FIFO 挂起）；写/编辑额外拒 `nlink>1`（硬链接写穿）；
 *   写/编辑/mkdir 还拒绝路径里含 `.git` / `.husky` / `.githooks` 目录的目标（大小写不敏感），根以下任意深度都算
 *   （含 `.git/modules/**`；宿主之后会执行/读取这些钩子与配置）。读不受此限。
 *   **不在子进程里执行**——这是约束，不是进程隔离。
 *
 * 已知上限（以下均未证明）：
 * - subprocess 没有 OS 级文件系统/网络隔离：同 uid 的命令仍能访问 cwd 之外的路径、发起网络；
 *   拦截靠 Path A/B 的词法判定 + 本文件的 cwd/env/HOME 约束。需要更强的隔离请选 container，但它也有下面列出的缺口。
 * - subprocess 清扫只覆盖**同进程组**：`setsid` / `setsid -f` / 双 fork 脱离的后台进程会存活
 *   （我们只销毁自己这端的管道，不再等它）。要杜绝残留，只能靠 container：容器退出时，`&` / `setsid -f` / 双 fork 的后台进程会随容器的 pid 命名空间一起消失（已实测）。
 * - container 把 writeRoot 以 rw 挂进去：容器内命令的写入**会落到宿主磁盘**。即使 `.git`、
 *   `.husky`、`.githooks` 叠了只读，仍可写 `package.json` scripts、`Makefile`、`.vscode`、
 *   `.envrc`、CI 配置等宿主之后会执行的文件；`.env` 等根内敏感文件在容器内也可见。
 *   容器隔离的是 env / 网络 / 根以外的宿主路径，不是「容器内写入对宿主无副作用」。
 *   `.git` 叠只读意味着容器内 `git commit` 等写操作会失败。
 * - container 网络一律是 none；TaskPolicy 写了 public-http/allowlist 也放不开（无代理实现），实际比策略更严。
 *   DOCKER_HOST 指向远端 daemon 时，挂载路径按远端主机解析。
 * - container 路径的实测范围：docker 26.1.5（rootful dockerd、vfs、cgroup v2、`--iptables=false`），
 *   `tests/provable-dispatch-p3-live-docker.test.ts`。**未验证**：rootless docker / podman / Docker Desktop /
 *   远端 daemon / 其它内核与 seccomp 配置；网络只验证了「容器内无外部网卡」，没有在有外网的宿主上做对照。
 * - container 的只读叠加只覆盖 rw 根下**已存在**、深度 ≤ 6、且不在 `node_modules` / `.git` 内的 `.git` / `.husky` /
 *   `.githooks`（含 worktree 的 `.git` 文件）：更深的嵌套、`node_modules/.husky`、以及容器内之后新建的
 *   `.git`（如 `git init` 写出 `.git/config` 的 fsmonitor/sshCommand）都不在保护内。深度 >6 的目录不扫描，
 *   只在每个根首次出现时 `console.warn` 一次（不 fail-closed，否则会拒绝常见的深层仓库）。
 *   扫描每次 exec 都重做（异步，不阻塞事件循环，不缓存）：遇到读不了的目录、目录数 >20000 或耗时 >5s、
 *   嵌套的 `.git` 是 symlink、或叠加路径含 `,` `"` 等字符，一律 fail-closed 抛错（报错点名路径并给修复提示）；
 *   因此超大 writeRoot 会让每次 exec 先花最多 5s 后失败。自我 DoS 面：容器内命令能造出 `chmod 000` 目录、symlink `.git`、
 *   含逗号的 `.git` 目录，之后该根上的容器 bash 持续失败，需在宿主上手工清理或收窄根。
 * - container 根校验：精确拒 `/`、`/home`、`/var`、`/opt`、`/srv`、tmpdir、HOME 及其祖先；前缀拒系统目录
 *   （`/etc`、`/usr`、`/proc`、`/sys`、`/var/lib` 等）与 HOME 下的凭据/配置目录（`~/.ssh`、`~/.aws`、`~/.config`…）；
 *   根本身是 symlink 拒（中间段 symlink 经 realpath 后再校验）。这仍是纵深防御的**有限名单**：
 *   不在名单里的敏感目录（例如 `/mnt` 下的盘、`~/Documents`）不会被拦。
 * - rw 根内宿主预先创建的硬链接（指向根外同盘文件）在容器里可读、可写穿；容器内自己建不了指向根外的硬链接。
 * - container 不限制磁盘写入量（只限 /tmp tmpfs 256m）；rw 根里写满磁盘由宿主文件系统配额负责。
 * - 沙箱模式下宿主在构造期给的基础工具：`grep` / `find` / `ls`（宿主 rg/fd/readdir，无法 realpath 约束）
 *   会被直接拒绝；其它名字（非 bash/read/write/edit）仍在宿主进程内执行，**不**受本文件的 realpath / O_NOFOLLOW
 *   约束，只靠 Path B 的词法判定（symlink 可越根）。
 * - exit 后超过 grace（250ms）才产生的后台输出会丢（管道已销毁）。
 * - 调用方给的 timeout 不受 defaultTimeoutSec 约束（它只是缺省）；超大值会被钳到 setTimeout 上限。
 * - baseToolsOverride 不在本模块范围；pi SDK 1.2.0 不转发它（见 tool-surface.ts）。
 * - realpath 校验与 open 之间存在目录级竞态（O_NOFOLLOW 只管最后一段）。
 * - 读不拒 `nlink>1`（pnpm 等硬链接依赖树会误伤）；硬链接读可读到同盘根外文件内容。
 * - 同一目录下 bash 与 fs 工具共享磁盘；沙箱不提供事务/回滚。
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { access, lstat as lstatAsync, mkdir, open, readdir as readdirAsync } from "node:fs/promises";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { BashOperations, EditOperations, ReadOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import {
  buildOrchestratorChildEnv,
  dockerClientEnv,
  dockerEnsureGone,
  dockerKillAndRm,
  probeDockerAvailable,
} from "../workflow/process-sandbox.js";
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
/** 容器资源默认值（可由 ToolSandboxContext 覆盖）。memory-swap 与 memory 相同＝不允许用 swap。 */
const DEFAULT_PIDS_LIMIT = 512;
const DEFAULT_MEMORY = "1g";
const DEFAULT_CPUS = "2";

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

/**
 * N-7：grep/find/ls 走宿主 ripgrep/fd/readdir，操作接缝不能做 realpath 约束（SDK 的 grep/find
 * 只暴露 isDirectory/readFile/glob，真正的遍历在宿主二进制里）。沙箱模式下直接拒，不放行也不假装约束。
 */
export const UNCONFINED_HOST_FS_TOOL_NAMES = ["grep", "find", "ls"] as const;

export function assertNoUnconfinedHostFsTools(
  tools: ReadonlyArray<{ name: string }> | undefined,
  source: string,
): void {
  for (const t of tools ?? []) {
    if ((UNCONFINED_HOST_FS_TOOL_NAMES as readonly string[]).includes(t.name)) {
      throw modeError(
        `${source} provides tool "${t.name}" which runs on the host without realpath confinement (fail-closed under the tool sandbox; remove it or disable DW_TOOL_SANDBOX)`,
      );
    }
  }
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
  /** 本 ctx 起的容器统一带 `--label dw-tool-sandbox=<sandboxId>`（只用于观测，没有按标签的清扫）。 */
  sandboxId: string;
  /** container 资源限制（缺省 pids 512 / memory 1g / cpus 2）。 */
  pidsLimit?: number;
  memory?: string;
  cpus?: string;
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
  pidsLimit?: number;
  memory?: string;
  cpus?: string;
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
    sandboxId: randomUUID(),
    pidsLimit: options.pidsLimit,
    memory: options.memory,
    cpus: options.cpus,
  };
  // 容器模式：根路径不合格就在装配期失败，而不是等到第一次 exec。
  if (ctx.mode === "container") {
    // 根本身（最后一段）是 symlink：realpath 会悄悄换成另一个目录再挂载，拒绝而不是跟随。
    for (const r of [...policy.fs.readRoot, ...policy.fs.writeRoot]) {
      const lexical = isAbsolute(r) ? normalize(r) : resolve(base, r);
      let st;
      try {
        st = lstatSync(lexical);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        throw modeError(`container: root is a symlink (${lexical}); refusing to follow it into a mount`);
      }
    }
    computeContainerMounts(ctx);
  }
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

/**
 * 宿主进程内的 write/edit/mkdir 不得落进 `.git` / `.husky` / `.githooks`（任意深度，含 `.git/modules/**` 的
 * hooks 与 config、`.git/worktrees/**`）：这些文件宿主之后会当配置/钩子执行。与容器内的只读叠加同口径，
 * 但这里按路径段匹配，不受「叠加只覆盖深度 ≤ 6、已存在」的限制。读不受此限（敏感文件另有判定）。
 */
function assertNotHostExecutedDir(ctx: ToolSandboxContext, toolName: string, real: string): void {
  // 只看根以下的路径段：根本身恰好位于某个 `.git` 之类的目录里时不应让整个根不可写。
  const root = ctx.writeRoots.find((r) => underAny(real, [r]));
  const segs = (root ? relative(root, real) : real).split(sep);
  for (const seg of segs) {
    // 大小写不敏感（macOS APFS / Windows 上 `.GIT` 与 `.git` 是同一目录）；Linux 上多拒 `.GIT` 无害。
    if ((PROTECTED_ENTRIES as readonly string[]).includes(seg.toLowerCase())) {
      deny(ctx, toolName, `write into host-executed hook/config dir (${seg}) is not allowed (${real})`);
    }
  }
}

function confineWrite(ctx: ToolSandboxContext, toolName: string, p: string): string {
  const real = confine(ctx, toolName, p, ctx.writeRoots, "writeRoot");
  assertNotHostExecutedDir(ctx, toolName, real);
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
      writeNoFollow(ctx, "write", confineWrite(ctx, "write", p), content),
    mkdir: async (dir) => {
      await mkdir(confineWrite(ctx, "write", dir), { recursive: true });
    },
  };
}

export function createConfinedEditOperations(ctx: ToolSandboxContext): EditOperations {
  return {
    readFile: async (p) => readNoFollow(ctx, "edit", confine(ctx, "edit", p, ctx.writeRoots, "writeRoot")),
    writeFile: async (p, content) =>
      writeNoFollow(ctx, "edit", confineWrite(ctx, "edit", p), content),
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

/** 精确匹配拒绝：这些目录本身太宽（其下合法项目路径如 /opt/proj、/srv/app 仍放行）。 */
const WIDE_MOUNT_ROOTS = new Set(["/", "/home", "/opt", "/srv", "/var", "/mnt", "/media", "/Users", "/Volumes"]);

/** 前缀拒绝：根等于或位于其下即拒（系统/凭据/运行时目录）。 */
const FORBIDDEN_MOUNT_PREFIXES = [
  "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr",
  "/snap", "/var/lib", "/var/run", "/var/log", "/var/spool", "/var/cache", "/var/db",
];

/** `$HOME` 下的敏感子目录：根等于或位于其下即拒。 */
const FORBIDDEN_HOME_SUBDIRS = [
  ".ssh", ".gnupg", ".aws", ".azure", ".config", ".docker", ".kube", ".npm", ".cache", ".local",
  ".password-store", ".gcloud", ".terraform.d", ".netrc", ".npmrc",
];

function isUnder(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith(sep) ? prefix : `${prefix}${sep}`);
}

export interface ContainerMount {
  src: string;
  dst: string;
  mode: "rw" | "ro";
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function assertMountRoot(root: string): void {
  // `--mount type=bind,src=…,dst=…` 以 `,` 分字段（CSV 引号规则），所以 `,` / `"` 必须拒；`:` 在 --mount 下已不必须拒，拒了更严；
  // 换行/NUL 不可能是合法工作目录。
  if (!isAbsolute(root) || /[:,\0\r\n"]/.test(root)) {
    throw modeError(`container mount root not allowed (must be absolute without ':' ',' quotes/newlines): ${JSON.stringify(root)}`);
  }
  if (root !== normalize(root)) {
    throw modeError(`container mount root not normalized: ${JSON.stringify(root)}`);
  }
  if (WIDE_MOUNT_ROOTS.has(root)) {
    throw modeError(`container mount root too broad: ${root}`);
  }
  for (const prefix of FORBIDDEN_MOUNT_PREFIXES) {
    // 同时比对 prefix 的 realpath（如 /lib -> /usr/lib 的 merged-usr 系统）。
    if (isUnder(root, prefix) || isUnder(root, realOrSelf(prefix))) {
      throw modeError(`container mount root inside forbidden system path (${prefix}): ${root}`);
    }
  }
  const tmp = realOrSelf(tmpdir());
  if (root === tmp) throw modeError(`container mount root too broad: ${root}`);
  const home = (() => {
    try {
      return realpathSync(homedir());
    } catch {
      return undefined;
    }
  })();
  if (home) {
    if (root === home || isUnder(home, root)) {
      throw modeError(`container mount root would expose HOME (${root})`);
    }
    for (const sub of FORBIDDEN_HOME_SUBDIRS) {
      if (isUnder(root, join(home, sub))) {
        throw modeError(`container mount root inside sensitive HOME path (~/${sub}): ${root}`);
      }
    }
  }
}

/**
 * 在 rw 根下找宿主会执行的目录（`.git` / `.husky` / `.githooks`），含嵌套（深度上限）。
 * 不下潜进 `.git` 与 `node_modules`。fail-closed：访问目录数超上限、超时、或遇到读不了的目录
 * （无法证明里面没有 `.git`）都抛错。深度 > 6 的部分**不扫**（不抛）：每个根首次遇到时 `console.warn` 一次。
 */
const NESTED_SCAN_MAX_DEPTH = 6;
const NESTED_SCAN_MAX_DIRS = 20000;
const NESTED_SCAN_DEADLINE_MS = 5000;
const truncationWarned = new Set<string>();

function warnScanTruncated(root: string, count: number): void {
  if (count === 0 || truncationWarned.has(root)) return;
  truncationWarned.add(root);
  console.warn(
    `[workflow] 容器工具沙箱：${root} 下有 ${count} 个目录深度超过 ${NESTED_SCAN_MAX_DEPTH}，其中的 .git/.husky/.githooks 不会叠只读（已知上限）`,
  );
}

/** 扫描类 fail-closed 的修复提示（宿主侧 write/edit 改不了这些路径，需在宿主 shell 里处理）。 */
const SCAN_FIX_HINT =
  "Fix: on the host, remove or fix the offending path (restore permissions with `chmod -R u+rwx`, delete the bad symlink or the directory whose name contains ',' '\"' ':' or newlines) or narrow writeRoot; the sandboxed bash stays unavailable on this root until then.";

function scanUnreadable(path: string, error: unknown): WorkflowError {
  const code = (error as NodeJS.ErrnoException)?.code ?? String(error);
  return modeError(
    `container: cannot read ${path} (${code}); cannot prove there is no nested .git/.husky/.githooks under it (fail-closed). ${SCAN_FIX_HINT}`,
  );
}

function tooManyDirs(root: string): WorkflowError {
  return modeError(
    `container: writeRoot too large to scan for nested .git/.husky/.githooks (>${NESTED_SCAN_MAX_DIRS} dirs or >${NESTED_SCAN_DEADLINE_MS}ms under ${root}); narrow the root (fail-closed). ${SCAN_FIX_HINT}`,
  );
}

function isScanSkippable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** 同步版：装配期用（一次）。每次 exec 走 `findProtectedEntriesAsync`。 */
export function findProtectedEntries(root: string): string[] {
  const found: string[] = [];
  let visited = 0;
  let truncated = 0;
  const started = Date.now();
  const walk = (dir: string, depth: number): void => {
    for (const entry of PROTECTED_ENTRIES) {
      const p = join(dir, entry);
      let st;
      try {
        st = lstatSync(p);
      } catch (error) {
        if (isScanSkippable(error)) continue;
        throw scanUnreadable(p, error);
      }
      if (st.isSymbolicLink()) {
        throw modeError(`container: protected entry is a symlink (${p}); refusing to mount. ${SCAN_FIX_HINT}`);
      }
      found.push(p);
    }
    let names: import("node:fs").Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isScanSkippable(error)) return;
      throw scanUnreadable(dir, error);
    }
    const subdirs = names.filter(
      (d) =>
        d.isDirectory() &&
        d.name !== ".git" &&
        d.name !== "node_modules" &&
        !(PROTECTED_ENTRIES as readonly string[]).includes(d.name),
    );
    if (depth >= NESTED_SCAN_MAX_DEPTH) {
      truncated += subdirs.length;
      return;
    }
    for (const d of subdirs) {
      visited += 1;
      if (visited > NESTED_SCAN_MAX_DIRS || Date.now() - started > NESTED_SCAN_DEADLINE_MS) throw tooManyDirs(root);
      walk(join(dir, d.name), depth + 1);
    }
  };
  walk(root, 0);
  warnScanTruncated(root, truncated);
  return found;
}

/** 异步版（每次容器 exec 前跑）：不阻塞事件循环；同样有目录数 / 时间上限，超限 fail-closed。 */
export async function findProtectedEntriesAsync(root: string): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  let truncated = 0;
  const started = Date.now();
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of PROTECTED_ENTRIES) {
      const p = join(dir, entry);
      let st;
      try {
        st = await lstatAsync(p);
      } catch (error) {
        if (isScanSkippable(error)) continue;
        throw scanUnreadable(p, error);
      }
      if (st.isSymbolicLink()) {
        throw modeError(`container: protected entry is a symlink (${p}); refusing to mount. ${SCAN_FIX_HINT}`);
      }
      found.push(p);
    }
    let names: import("node:fs").Dirent[];
    try {
      names = await readdirAsync(dir, { withFileTypes: true });
    } catch (error) {
      if (isScanSkippable(error)) return;
      throw scanUnreadable(dir, error);
    }
    const subdirs = names.filter(
      (d) =>
        d.isDirectory() &&
        d.name !== ".git" &&
        d.name !== "node_modules" &&
        !(PROTECTED_ENTRIES as readonly string[]).includes(d.name),
    );
    if (depth >= NESTED_SCAN_MAX_DEPTH) {
      truncated += subdirs.length;
      return;
    }
    for (const d of subdirs) {
      visited += 1;
      if (visited > NESTED_SCAN_MAX_DIRS || Date.now() - started > NESTED_SCAN_DEADLINE_MS) throw tooManyDirs(root);
      await walk(join(dir, d.name), depth + 1);
    }
  };
  await walk(root, 0);
  warnScanTruncated(root, truncated);
  return found;
}

function assertRootIsDirectory(root: string): void {
  // rootful daemon 对不存在的 `-v` 源会替你 mkdir（root 属主）；这里先要求根存在且是目录。
  let st;
  try {
    st = statSync(root);
  } catch {
    throw modeError(`container mount root does not exist: ${root} (create it first; refusing to let the docker daemon create it)`);
  }
  if (!st.isDirectory()) throw modeError(`container mount root is not a directory: ${root}`);
}

/**
 * 校验根并算出挂载列表：writeRoot rw、readRoot ro、宿主可执行目录叠 ro。不合格即抛（fail-closed）。
 * `protectedEntries` 缺省时同步扫描（装配期）；每次 exec 前由异步扫描结果传入。
 */
export function computeContainerMounts(ctx: ToolSandboxContext, protectedEntries?: readonly string[]): ContainerMount[] {
  const mounts: ContainerMount[] = [];
  const seen = new Set<string>();
  for (const root of ctx.writeRoots) {
    assertMountRoot(root);
    assertRootIsDirectory(root);
    if (seen.has(root)) continue;
    seen.add(root);
    mounts.push({ src: root, dst: root, mode: "rw" });
  }
  for (const root of ctx.readRoots) {
    assertMountRoot(root);
    assertRootIsDirectory(root);
    if (seen.has(root) || underAny(root, ctx.writeRoots)) continue;
    seen.add(root);
    mounts.push({ src: root, dst: root, mode: "ro" });
  }
  // 只对 rw 根叠加：容器内改这些会在宿主下次 git/husky 运行时变成宿主侧执行。
  // 含嵌套（深度 ≤ 6）；不进 node_modules / .git。
  const overlays = protectedEntries ?? ctx.writeRoots.flatMap((root) => findProtectedEntries(root));
  for (const p of overlays) {
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      assertMountRoot(p);
    } catch (error) {
      throw modeError(
        `container: protected entry ${JSON.stringify(p)} cannot be mounted read-only (${error instanceof Error ? error.message : String(error)}). ${SCAN_FIX_HINT}`,
      );
    }
    mounts.push({ src: p, dst: p, mode: "ro" });
  }
  return mounts;
}

/** 每次容器 exec 前用：异步扫描嵌套 `.git` 等，再算挂载（扫描不阻塞事件循环）。 */
export async function computeContainerMountsAsync(ctx: ToolSandboxContext): Promise<ContainerMount[]> {
  const overlays: string[] = [];
  for (const root of ctx.writeRoots) overlays.push(...(await findProtectedEntriesAsync(root)));
  return computeContainerMounts(ctx, overlays);
}

/** 容器内 shell 参数（便于断言）。根不合格抛错。 */
export function buildToolContainerArgs(options: {
  ctx: ToolSandboxContext;
  cwd: string;
  command: string;
  name: string;
  uid?: number;
  gid?: number;
  /** 缺省同步扫描；exec 路径传入异步扫描的结果。 */
  mounts?: ContainerMount[];
}): string[] {
  const { ctx } = options;
  const args = [
    "run",
    "--rm",
    "--name",
    options.name,
    "--label",
    `dw-tool-sandbox=${ctx.sandboxId}`,
    "--network",
    "none",
    "--pull=never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(ctx.pidsLimit ?? DEFAULT_PIDS_LIMIT),
    "--memory",
    ctx.memory ?? DEFAULT_MEMORY,
    "--memory-swap",
    ctx.memory ?? DEFAULT_MEMORY,
    "--cpus",
    ctx.cpus ?? DEFAULT_CPUS,
    "--ipc",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=256m",
  ];
  const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const gid = options.gid ?? (typeof process.getgid === "function" ? process.getgid() : undefined);
  if (uid !== undefined && gid !== undefined) args.push("--user", `${uid}:${gid}`);

  // --mount 而不是 -v：源路径不存在时报错，而不是让 rootful daemon 替你建一个 root 属主的目录。
  for (const m of options.mounts ?? computeContainerMounts(ctx)) {
    args.push("--mount", `type=bind,src=${m.src},dst=${m.dst}${m.mode === "ro" ? ",readonly" : ""}`);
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
    // 镜像带 ENTRYPOINT 时，`image bash -c cmd` 会把 bash 当参数交给 ENTRYPOINT（命令不执行却 exit 0）。
    // 固定 entrypoint=bash，探测与真实运行一致。
    "--entrypoint",
    "bash",
    ctx.image,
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
      let child: ChildProcess | undefined;
      let total = 0;
      let overflow = false;
      let timedOut = false;
      let stopRequested = false;
      let created = false;

      // container：杀 docker CLI 不等于杀容器。容器采用 create → start -a 两步：create 一旦发出就**等它结束**
      // （不去杀 create 的 CLI），所以不会出现「CLI 被杀、守护进程随后才建出容器」的 Created 孤儿；
      // stop 发生在 create 之前/期间时，create 结束后直接不 start，由 finally 的 dockerEnsureGone 收掉。
      let cleanup: Promise<void> | undefined;
      const stop = () => {
        stopRequested = true;
        if (ctx.mode === "container" && created && !cleanup) cleanup = dockerKillAndRm(spawnFn, containerName);
        if (child) killGroup(child);
      };

      const onAbort = () => stop();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);

      try {
        if (ctx.mode === "container") {
          const mounts = await computeContainerMountsAsync(ctx);
          if (!stopRequested) {
            const runArgs = buildToolContainerArgs({ ctx, cwd: realCwd, command, name: containerName, mounts });
            await dockerCreate(spawnFn, ["create", ...runArgs.slice(1)]);
            created = true;
          }
          if (!stopRequested) {
            child = spawnFn("docker", ["start", "-a", containerName], {
              env: dockerClientEnv(),
              stdio: ["ignore", "pipe", "pipe"],
              detached: true,
            });
          }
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

        if (!child) {
          // stop 发生在命令启动之前（create 期间）：没有进程可等。
          if (signal?.aborted) throw new Error("aborted");
          if (timedOut) throw new Error(`timeout:${effectiveTimeoutSec}`);
          throw new Error("tool-sandbox: stopped before the command started");
        }
        const running = child;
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
        running.stdout?.on("data", handle);
        running.stderr?.on("data", handle);
        // stop() 在 child 出现之前被调过（例如 start 刚发出时超时）：补杀。
        if (stopRequested) killGroup(running);

        // 以 `exit` 为准而非 `close`：`cmd &` 会让后台进程攥着 stdout，`close` 迟迟不来。
        // exit 后给 stdio 短 grace 排空，之后清扫同进程组并销毁管道。
        // 清扫只覆盖同进程组：setsid/双 fork 脱离者存活（见文件头「已知上限」）。
        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveRun, rejectRun) => {
            let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
            let settled = false;
            let outEnded = !running.stdout;
            let errEnded = !running.stderr;
            let graceTimer: NodeJS.Timeout | undefined;
            const finish = () => {
              if (settled || !exited) return;
              settled = true;
              if (graceTimer) clearTimeout(graceTimer);
              if (ctx.mode === "subprocess") killGroup(running);
              running.stdout?.destroy?.();
              running.stderr?.destroy?.();
              resolveRun(exited);
            };
            running.once("error", (err) => {
              if (settled) return;
              settled = true;
              if (graceTimer) clearTimeout(graceTimer);
              rejectRun(err);
            });
            running.stdout?.once("end", () => {
              outEnded = true;
              if (exited && errEnded) finish();
            });
            running.stderr?.once("end", () => {
              errEnded = true;
              if (exited && outEnded) finish();
            });
            running.once("exit", (code, sig) => {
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
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (ctx.mode === "container") {
          // 任何出口（正常 / 超时 / 中止 / 超限 / 报错）都收尾：必要时 kill，然后 rm -f 到容器不存在为止（上限 ~10s）。
          if (stopRequested || timedOut || overflow || signal?.aborted) stop();
          if (cleanup) await cleanup;
          await dockerEnsureGone(spawnFn, containerName);
        }
        rmSync(sandboxHome, { recursive: true, force: true });
      }
    },
  };
}

/** `docker create`：发出后一定等它结束（上限 120s）；失败抛带 stderr 的错。 */
async function dockerCreate(spawnFn: SpawnFn, args: string[]): Promise<void> {
  await new Promise<void>((resolveCreate, rejectCreate) => {
    let child: ChildProcess;
    try {
      child = spawnFn("docker", args, { env: dockerClientEnv(), stdio: ["ignore", "ignore", "pipe"] });
    } catch (error) {
      rejectCreate(error);
      return;
    }
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < 2000) stderr += c.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // gone
      }
      rejectCreate(new Error("tool-sandbox: docker create timed out after 120s"));
    }, 120_000);
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectCreate(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveCreate();
      else rejectCreate(new Error(`tool-sandbox: docker create failed (exit ${code}): ${stderr.trim().slice(0, 400)}`));
    });
  });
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
  /** 在镜像里跑 `bash -c true`；返回失败原因（undefined=通过）。 */
  probeImageShell?: (image: string) => Promise<string | undefined>;
}

/**
 * 镜像必须有 bash（工具用 `bash -c`）。探测与真实运行用同一组关键旗标：`--entrypoint bash`、`--user`、PATH、
 * `--read-only` + tmpfs、网络 none、cap-drop；带 ENTRYPOINT 的镜像因此不会「探测过了、真实命令却被当参数吞掉」。
 */
async function dockerImageShellProbe(image: string): Promise<string | undefined> {
  const name = `dw-tool-probe-${randomUUID()}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const result = await new Promise<string | undefined>((resolveProbe) => {
    const child = nodeSpawn(
      "docker",
      [
        "run", "--rm", "--name", name, "--network", "none", "--pull=never", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", "/tmp:rw,nosuid,size=16m",
        ...(uid !== undefined && gid !== undefined ? ["--user", `${uid}:${gid}`] : []),
        "-e", "HOME=/tmp", "-e", "PATH=/usr/local/bin:/usr/bin:/bin",
        "--entrypoint", "bash", image, "-c", "true",
      ],
      { stdio: ["ignore", "ignore", "pipe"], env: dockerClientEnv() },
    );
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => {
      if (stderr.length < 500) stderr += c.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe("timed out after 60s");
    }, 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveProbe(err.message);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveProbe(code === 0 ? undefined : `exit ${code}: ${stderr.trim().slice(0, 300)}`);
    });
  });
  // 超时被杀的是 CLI；容器按名收掉。
  await dockerEnsureGone(nodeSpawn as never, name, 5000);
  return result;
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
  const shellFailure = await (deps.probeImageShell ?? dockerImageShellProbe)(image);
  if (shellFailure !== undefined) {
    throw modeError(
      `tool sandbox image "${image}" cannot run \`bash -c true\` (${shellFailure}). The tool sandbox needs bash in the image; refusing to start.`,
    );
  }
}
