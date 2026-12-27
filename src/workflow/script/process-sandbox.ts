/**
 * 编排沙箱：模式解析、能力探测、子进程/容器启动规格、启动前断言。
 *
 * - `worker`（默认）：宿主内 `worker_threads` + vm。
 * - `subprocess`：`child_process.fork(script-subprocess)`，剥掉敏感环境变量；
 *   子进程内再开 Worker 与本地 SAB。跨进程的同步调用走 IPC，不共享 SAB。
 * - `container`：`docker create` + `docker start -a -i` + NDJSON stdio。需要 docker CLI，
 *   `--pull=never`，镜像缺失即 fail-closed。参数固定 `--network none --cap-drop ALL
 *   --read-only --security-opt no-new-privileges --ipc none --user <host uid:gid>
 *   --entrypoint node`（盖掉镜像 ENTRYPOINT），外加 `--pids-limit/--memory/--cpus`
 *   与 `--name`（按名 kill）；仓库根只读挂入，`/tmp` 为 tmpfs（nosuid,nodev,noexec）。
 *   镜像由 `DW_ORCHESTRATOR_DOCKER_IMAGE` 指定，默认 `node:20-bookworm-slim`，须本地已有。
 *   验证环境只有 docker 26.1.5（rootful、vfs），见
 *   tests/system/provable-dispatch-orchestrator-live-docker.test.ts；其他运行时未验证。
 *   终止时按名称 kill，随后用 `dockerEnsureGone`（先 inspect，再 `rm -f`，短退避，上限 10 秒）
 *   尽量等待容器消失。超过上限或连不上 daemon 时放弃重试且不抛错，只对该容器名调用一次
 *   `console.warn`，此时可能仍有容器残留。
 *
 * SharedArrayBuffer 无法跨 `child_process` 或容器边界共享，这是硬上限。脚本侧
 * `budget.spent()` / `spentCost()` 的同步语义因此改成「子进程内 SAB + 宿主 sync-result」。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { buildOrchestratorChildEnv } from "../../sandbox/shared.js";
import { resolveOrchestratorSandboxMode, resolveOrchestratorSelection, type OrchestratorSandboxMode } from "../../sandbox/mode.js";
import { dockerImageExistsLocally, probeDockerAvailable } from "../../sandbox/docker.js";
export { buildOrchestratorChildEnv, dockerClientEnv, isSensitiveEnvKey } from "../../sandbox/shared.js";
export { resolveOrchestratorSandboxMode, resolveOrchestratorSelection } from "../../sandbox/mode.js";
export type { OrchestratorSandboxMode } from "../../sandbox/mode.js";
export {
  dockerEnsureGone,
  dockerImageExistsLocally,
  dockerKillAndRm,
  probeDockerAvailable,
} from "../../sandbox/docker.js";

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


export async function probeSandboxCapabilities(): Promise<SandboxCapabilities> {
  const docker = await probeDockerAvailable();
  return {
    canFork: true,
    dockerAvailable: docker.available,
    dockerDetail: docker.detail,
  };
}

export function resolveScriptSubprocessEntry(): URL {
  return new URL("./script-subprocess.js", import.meta.url);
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
        `provable dispatch: subprocess isolation probe failed (code=${result.code} stderr=${result.stderr.slice(0, 200)})`,
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { retryable: false },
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
      `provable dispatch: ${label} not allowed for --mount (must be absolute without ':' ',' quotes/newlines): ${JSON.stringify(path)}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { retryable: false },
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
  // 工作目录可以不在仓库根之内（工程本身不是本仓库，或在 worktree 里跑）。容器只挂仓库根时，
  // `-w` 会指到镜像里不存在的目录，而 `--read-only` 又建不出来 —— 启动直接失败。
  const mounts = [`type=bind,src=${options.repoRoot},dst=${options.repoRoot},readonly`];
  if (options.hostCwd !== options.repoRoot && !options.hostCwd.startsWith(`${options.repoRoot}/`)) {
    mounts.push(`type=bind,src=${options.hostCwd},dst=${options.hostCwd},readonly`);
  }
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
    ...mounts.flatMap((mount) => ["--mount", mount]),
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

/**
 * 从模块位置向上找最近的 `package.json`：源码检出时它是仓库根，打成 `dist/` 或装成
 * 包时它是包根。不数层数——文件进子目录或被打包都不改变这个根。
 */
export function resolveRepoRootFromModule(metaUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(metaUrl));
  for (let dir = here; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dirname(dir) === dir) {
      throw new WorkflowError(
        `provable dispatch: cannot locate repository root above ${here} (no package.json)`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { retryable: false },
      );
    }
  }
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

  // 容器后端
  if (!plan.capabilities.dockerAvailable) {
    throw new WorkflowError(
      `provable dispatch: DW_ORCHESTRATOR_SANDBOX=container but docker unavailable (${plan.capabilities.dockerDetail ?? "unknown"}). Refusing silent downgrade to worker.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { retryable: false },
    );
  }

  const entry = fileURLToPath(resolveScriptSubprocessEntry());
  // 在 ts 测试框架下该文件可能是 .ts，两种都接受。
  const entryTs = entry.replace(/\.js$/, ".ts");
  if (!existsSync(entry) && !existsSync(entryTs)) {
    throw new WorkflowError(
      `provable dispatch: container mode entry missing (${entry}). Refusing silent downgrade.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { retryable: false },
    );
  }

  // 镜像必须本地已有（--pull=never）；缺了在这里给清楚的错，而不是等 docker run 失败。
  const image = resolveOrchestratorSelection(env).image!;
  if (!(await dockerImageExistsLocally(image))) {
    throw new WorkflowError(
      `provable dispatch: container image "${image}" not present locally (docker run uses --pull=never). Refusing silent pull/downgrade.`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { retryable: false },
    );
  }

  return { ...plan, effectiveWired: "container" };
}

