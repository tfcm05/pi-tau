/**
 * P2.1 编排沙箱：模式解析、能力探测、子进程/容器启动规格、启动前断言。
 *
 * - `worker`（默认）：host 内 `worker_threads` + vm（既有路径）。
 * - `subprocess`：`child_process.fork(script-subprocess)`，剥敏感环境；
 *   子进程内再开 Worker + 本地 SAB。跨进程 sync 走 IPC（非共享 SAB）。
 * - `container`：`docker create` + `docker start -a -i` + NDJSON stdio（需 docker CLI；`--pull=never`，
 *   镜像缺失 fail-closed）。带 `--network none --cap-drop ALL --read-only --security-opt no-new-privileges
 *   --pids-limit/--memory/--cpus --ipc none --user <host uid:gid> --entrypoint node`（覆盖镜像 ENTRYPOINT）
 *   与 `--name`（按名 kill）；仓库根 `--mount` 只读挂入；`/tmp` tmpfs（nosuid,nodev,noexec）。
 *   验证环境：docker 26.1.5（rootful、vfs），见 tests/provable-dispatch-p2.1-live-docker.test.ts；其它运行时未验证。
 *   create 先 await 完成；终止时按名 kill，再用 `dockerEnsureGone`（inspect → `rm -f`，短退避，上限 10s）尽量等到容器消失；超过上限仍在或 daemon 连不上则放弃重试、不抛错，但对该容器名 `console.warn` 一次，此时可能残留容器。
 *   镜像由 `DW_ORCHESTRATOR_DOCKER_IMAGE` 指定，默认 `node:20-bookworm-slim`（须本地已有）。
 *
 * SharedArrayBuffer 不能跨 `child_process` / 容器边界共享——这是架构硬上限；
 * 脚本侧 `budget.spent()` / `spentCost()` 同步语义由「子进程内 SAB + 宿主 sync-result」保持。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

export type OrchestratorSandboxMode = "worker" | "subprocess" | "container";

export type SandboxCapabilities = {
  canFork: boolean;
  dockerAvailable: boolean;
  dockerDetail?: string;
};

export type OrchestratorSandboxPlan = {
  requested: OrchestratorSandboxMode;
  /** 实际将承载编排脚本的模式（与 requested 一致，或 assert 已拒绝）。 */
  effectiveWired: OrchestratorSandboxMode;
  capabilities: SandboxCapabilities;
  limits: string[];
};

export type ContainerLaunchSpec = {
  command: string;
  args: string[];
  image: string;
  entryInContainer: string;
  /** `--name`：宿主按名 `docker kill` / `rm -f`（杀 docker CLI 不会杀容器）。 */
  name: string;
};

const HONEST_LIMITS = [
  "worker_threads + vm is not OS process isolation",
  "agent() still reaches host-allocated tools",
  "SharedArrayBuffer sync cannot cross process/container boundaries; subprocess/container use IPC sync-result into a child-local SAB",
  "container mode requires docker CLI + local image; docker run uses --pull=never (missing image fails closed, no implicit pull)",
  "subprocess/container strip host secrets from child env; host still executes agent() RPCs",
] as const;

const SENSITIVE_ENV_PREFIXES = [
  "AWS_",
  "OPENAI_",
  "ANTHROPIC_",
  "GITHUB_",
  "GH_",
  "NPM_",
  "DOCKER_",
  "DW_PROBE_",
  "PI_",
  "SSH_",
] as const;

const SENSITIVE_ENV_EXACT = new Set([
  "API_KEY",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "CREDENTIALS",
  "NODE_AUTH_TOKEN",
  "DW_ORCHESTRATOR_SANDBOX", // child must not re-assert / recurse
]);

/** 与子进程白名单同规则：敏感键名不得经 hostGate.env 覆盖。 */
export function isSensitiveEnvKey(key: string): boolean {
  if (SENSITIVE_ENV_EXACT.has(key)) return true;
  if (SENSITIVE_ENV_PREFIXES.some((p) => key.startsWith(p))) return true;
  if (/secret|password|token|api[_-]?key|credential/i.test(key)) return true;
  return false;
}


/**
 * docker **客户端**进程的 env：PATH + 让 rootless/context/远端 daemon 能连上的变量。
 * 只给 docker CLI 本身，不进容器（容器 env 只来自显式 `-e`）。
 * 注意：DOCKER_HOST 指向远端 daemon 时，`-v` 的路径按远端主机解析。
 */
export function dockerClientEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: parent.PATH ?? "/usr/bin:/bin" };
  for (const key of [
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "XDG_RUNTIME_DIR",
    "HOME",
  ]) {
    if (parent[key] !== undefined) out[key] = parent[key];
  }
  return out;
}

type SpawnLike = (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;

/** 跑一条 docker 子命令并等它结束（spawn 抛错 / error → exitCode 1；超时 → null），并带回 stderr 的前 500 字节。 */
function runDocker(
  spawnFn: SpawnLike,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawnFn("docker", args, { stdio: ["ignore", "ignore", "pipe"], env: dockerClientEnv() });
    } catch (error) {
      done({ code: 1, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (typeof child?.once !== "function") {
      done({ code: 1, stderr: "" });
      return;
    }
    let stderr = "";
    child.stderr?.on?.("data", (c: Buffer) => {
      if (stderr.length < 500) stderr += c.toString("utf8");
    });
    const timer = setTimeout(() => done({ code: null, stderr }), timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      done({ code: 1, stderr: err.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      done({ code, stderr });
    });
  });
}

/** 同一容器名的清理告警只发一次（一次 exec / 一次 terminate 内会收两轮）。 */
const cleanupWarned = new Set<string>();
function warnCleanup(name: string, reason: string): void {
  if (cleanupWarned.has(name)) return;
  cleanupWarned.add(name);
  if (cleanupWarned.size > 1000) cleanupWarned.clear();
  console.warn(`[workflow] 容器 ${name} 清理未完成：${reason}；可能残留容器，请用 \`docker ps -a\` 检查并手工 \`docker rm -f ${name}\``);
}

/**
 * 反复 `docker rm -f <name>` 并用 `docker container inspect` 确认，直到容器不存在（短退避，总上限 `capMs`，缺省 10s）。
 * 容器可能正处于 `--rm` 的「Removal In Progress」；调用方保证 `docker create` 已经结束（见 tool-sandbox），
 * 所以这里不会遇到「守护进程随后才建出容器」的竞态。
 * 不抛错，但放弃时（超过上限仍在 / 探测超时 / daemon 连不上）会对该容器名 `console.warn` 一次。
 * inspect 报「No such object/container」才算已清掉；其它非 0（daemon 不可用等）视为未能确认，告警后返回。
 */
export async function dockerEnsureGone(spawnFn: SpawnLike, name: string, capMs = 10_000): Promise<void> {
  const deadline = Date.now() + capMs;
  let delay = 50;
  for (;;) {
    const inspect = await runDocker(spawnFn, ["container", "inspect", name], 3000);
    if (inspect.code === 0) {
      if (Date.now() >= deadline) {
        warnCleanup(name, `${Math.round(capMs / 1000)}s 内仍存在`);
        return;
      }
    } else if (inspect.code === null) {
      warnCleanup(name, "docker inspect 超时");
      return;
    } else {
      // 没有 stderr（测试替身）或明确的 No such → 已不存在；否则是 daemon 连不上等，无法确认。
      if (inspect.stderr && !/no such (?:object|container)/i.test(inspect.stderr)) {
        warnCleanup(name, `docker inspect 失败：${inspect.stderr.trim().slice(0, 200)}`);
      }
      return;
    }
    await runDocker(spawnFn, ["rm", "-f", name], 5000);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 500);
  }
}

/** `docker kill <name>` 然后 `dockerEnsureGone`。 */
export async function dockerKillAndRm(spawnFn: SpawnLike, name: string, capMs = 10_000): Promise<void> {
  await runDocker(spawnFn, ["kill", name], 8000);
  await dockerEnsureGone(spawnFn, name, capMs);
}

export async function dockerImageExistsLocally(image: string, timeoutMs = 5000): Promise<boolean> {
  return await new Promise((resolveProbe) => {
    const child = spawn("docker", ["image", "inspect", image], { stdio: "ignore", env: dockerClientEnv() });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe(false);
    }, timeoutMs);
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

export function resolveOrchestratorSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): OrchestratorSandboxMode {
  const raw = String(env.DW_ORCHESTRATOR_SANDBOX ?? "worker").trim().toLowerCase();
  if (raw === "subprocess" || raw === "process" || raw === "fork") return "subprocess";
  if (raw === "container" || raw === "docker") return "container";
  return "worker";
}

export function probeSandboxCapabilitiesSync(): Pick<SandboxCapabilities, "canFork"> {
  return { canFork: true };
}

export async function probeDockerAvailable(timeoutMs = 2500): Promise<{
  available: boolean;
  detail: string;
}> {
  return await new Promise((resolveProbe) => {
    const child = spawn("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: dockerClientEnv(),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe({ available: false, detail: "docker info timed out" });
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveProbe({ available: false, detail: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolveProbe({ available: true, detail: `docker ${stdout.trim()}` });
      } else {
        resolveProbe({
          available: false,
          detail: (stderr || stdout || `exit ${code}`).trim().slice(0, 240),
        });
      }
    });
  });
}

export async function probeSandboxCapabilities(): Promise<SandboxCapabilities> {
  const docker = await probeDockerAvailable();
  return {
    canFork: true,
    dockerAvailable: docker.available,
    dockerDetail: docker.detail,
  };
}

/**
 * 子进程/容器可见环境：保留 PATH/locale/TMP，剥敏感前缀与探针密钥。
 * 不继承 `DW_ORCHESTRATOR_SANDBOX`，避免子进程再次 fork。
 */
export function buildOrchestratorChildEnv(
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: parent.PATH ?? "/usr/bin:/bin",
    HOME: parent.HOME ?? tmpdir(),
    TMPDIR: parent.TMPDIR ?? tmpdir(),
    LANG: parent.LANG,
    LC_ALL: parent.LC_ALL,
    TERM: parent.TERM,
  };
  // Allow NODE_OPTIONS only if it does not look like it injects secrets; prefer execArgv.
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_EXACT.has(key)) continue;
    if (SENSITIVE_ENV_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (/secret|password|token|api[_-]?key|credential/i.test(key)) continue;
    // Do not copy arbitrary host env — only allowlist above plus explicitly safe NODE_*.
    if (key === "NODE_PATH" || key === "NODE_EXTRA_CA_CERTS") {
      out[key] = value;
    }
  }
  // stdio mode marker is set by container launcher, not here.
  return out;
}

export function resolveScriptSubprocessEntry(): URL {
  return new URL("./script-subprocess.js", import.meta.url);
}

export function resolveScriptWorkerEntry(): URL {
  return new URL("./script-worker.js", import.meta.url);
}

/**
 * 真实 subprocess 探针：子进程看不到父进程注入的 DW_PROBE_SECRET。
 */
export async function runSubprocessIsolationProbe(): Promise<{
  ok: true;
  stdout: string;
  cwd: string;
}> {
  const cwd = mkdtempSync(join(tmpdir(), "dw-p2-sub-"));
  const script = join(cwd, "probe.mjs");
  writeFileSync(
    script,
    [
      "import { cwd } from 'node:process';",
      "const secret = process.env.DW_PROBE_SECRET;",
      "if (secret) { console.error('LEAK'); process.exit(2); }",
      "console.log(JSON.stringify({ ok: true, cwd: cwd() }));",
    ].join("\n"),
    "utf8",
  );
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolveRun) => {
      const child = spawn(process.execPath, [script], {
        cwd,
        env: buildOrchestratorChildEnv({
          ...process.env,
          DW_PROBE_SECRET: process.env.DW_PROBE_SECRET,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.on("error", (err) => {
        resolveRun({ code: 1, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        resolveRun({ code: code ?? 1, stdout, stderr });
      });
    });
    if (result.code !== 0 || result.stderr.includes("LEAK")) {
      throw new WorkflowError(
        `provable dispatch P2: subprocess isolation probe failed (code=${result.code} stderr=${result.stderr.slice(0, 200)})`,
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { recoverable: false },
      );
    }
    return { ok: true, stdout: result.stdout.trim(), cwd };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/**
 * 构造 docker run 风格的参数（实际执行时第一个词换成 `create`，见 sandbox-transport）。带 `--pull=never`：镜像必须本地已有，否则 docker 失败（不隐式 pull）。
 * 将仓库根只读挂进容器；协议走 stdout NDJSON，日志走 stderr。
 */

/** `--mount type=bind` CSV：路径不得含冒号/逗号/引号/换行（与工具沙箱 assertMountRoot 字符规则对齐）。 */
function assertOrchestratorMountPath(path: string, label: string): void {
  if (!path.startsWith("/") || /[:,\0\r\n"]/.test(path)) {
    throw new WorkflowError(
      `provable dispatch P2.1: ${label} not allowed for --mount (must be absolute without ':' ',' quotes/newlines): ${JSON.stringify(path)}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

export function buildContainerLaunchSpec(options: {
  image?: string;
  hostEntry: string;
  hostCwd: string;
  repoRoot: string;
  nodePathInContainer?: string;
  name?: string;
}): ContainerLaunchSpec {
  assertOrchestratorMountPath(options.repoRoot, "repoRoot");
  assertOrchestratorMountPath(options.hostCwd, "hostCwd");
  const image = options.image ?? process.env.DW_ORCHESTRATOR_DOCKER_IMAGE ?? "node:20-bookworm-slim";
  const nodeBin = options.nodePathInContainer ?? "node";
  const entryInContainer = options.hostEntry;
  const name = options.name ?? `dw-orch-${randomUUID()}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const gid = typeof process.getgid === "function" ? process.getgid() : undefined;
  const args = [
    "run",
    "--rm",
    "-i",
    "--name",
    name,
    "--network",
    "none",
    "--pull=never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
    "--memory",
    "2g",
    "--memory-swap",
    "2g",
    "--cpus",
    "2",
    "--ipc",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,noexec,size=256m",
    ...(uid !== undefined && gid !== undefined ? ["--user", `${uid}:${gid}`] : []),
    // 覆盖镜像自带的 ENTRYPOINT：否则带 ENTRYPOINT 的镜像会把 `node` 当作参数吞掉。
    "--entrypoint",
    nodeBin,
    "--mount",
    `type=bind,src=${options.repoRoot},dst=${options.repoRoot},readonly`,
    "-w",
    options.hostCwd,
    "-e",
    "HOME=/tmp",
    "-e",
    "DW_SANDBOX_TRANSPORT=stdio",
    image,
    entryInContainer,
  ];
  return { command: "docker", args, image, entryInContainer, name };
}

export function resolveRepoRootFromModule(metaUrl: string = import.meta.url): string {
  // .../src/workflow/process-sandbox.ts → repo root is two levels up from workflow/
  const here = dirname(fileURLToPath(metaUrl));
  // src/workflow → src → root
  return join(here, "..", "..");
}

export async function buildOrchestratorSandboxPlan(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrchestratorSandboxPlan> {
  const requested = resolveOrchestratorSandboxMode(env);
  const capabilities = await probeSandboxCapabilities();
  return {
    requested,
    effectiveWired: requested === "worker" ? "worker" : requested,
    capabilities,
    limits: [...HONEST_LIMITS],
  };
}

/**
 * 编排启动前断言。
 * - worker：直接通过
 * - subprocess：隔离探针通过后 **允许启动**（effectiveWired=subprocess）
 * - container：docker 可用且入口文件存在后允许；否则 fail-closed（不降级 worker）
 */
export async function assertOrchestratorSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrchestratorSandboxPlan> {
  const plan = await buildOrchestratorSandboxPlan(env);
  if (plan.requested === "worker") {
    return { ...plan, effectiveWired: "worker" };
  }

  if (plan.requested === "subprocess") {
    await runSubprocessIsolationProbe();
    return { ...plan, effectiveWired: "subprocess" };
  }

  // container
  if (!plan.capabilities.dockerAvailable) {
    throw new WorkflowError(
      `provable dispatch P2.1: DW_ORCHESTRATOR_SANDBOX=container but docker unavailable (${plan.capabilities.dockerDetail ?? "unknown"}). Refusing silent downgrade to worker.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  const entry = fileURLToPath(resolveScriptSubprocessEntry());
  // Under ts test harness the file may be .ts; accept either.
  const entryTs = entry.replace(/\.js$/, ".ts");
  if (!existsSync(entry) && !existsSync(entryTs)) {
    throw new WorkflowError(
      `provable dispatch P2.1: container mode entry missing (${entry}). Refusing silent downgrade.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  // 镜像必须本地已有（--pull=never）；缺了在这里给清楚的错，而不是等 docker run 失败。
  const image = env.DW_ORCHESTRATOR_DOCKER_IMAGE ?? "node:20-bookworm-slim";
  if (!(await dockerImageExistsLocally(image))) {
    throw new WorkflowError(
      `provable dispatch P2.1: container image "${image}" not present locally (docker run uses --pull=never). Refusing silent pull/downgrade.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  return { ...plan, effectiveWired: "container" };
}

