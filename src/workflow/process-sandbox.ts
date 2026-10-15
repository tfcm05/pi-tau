/**
 * P2 编排沙箱骨架（opt-in）。
 *
 * 默认仍是 `worker_threads` + vm（见 sandbox-limits.ts / script-worker.ts）。
 * 本模块提供：
 * - 模式解析（`DW_ORCHESTRATOR_SANDBOX`）
 * - 能力探测（fork / docker）
 * - 真实的 subprocess 隔离探针（剥敏感环境、独立 cwd）
 *
 * 诚实上限：SharedArrayBuffer 同步预算通道不能跨 `child_process` 共享，
 * 因此 **完整编排脚本路径尚未切到 subprocess/container**。
 * 若请求非 worker 模式，`assertOrchestratorSandboxMode` **fail-closed**，
 * 拒绝静默降级到 worker（避免「以为进了进程沙箱」）。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

export type OrchestratorSandboxMode = "worker" | "subprocess" | "container";

export type SandboxCapabilities = {
  canFork: boolean;
  dockerAvailable: boolean;
  dockerDetail?: string;
};

export type OrchestratorSandboxPlan = {
  requested: OrchestratorSandboxMode;
  /** 当前可实际承载编排脚本的模式；仅 worker 已接线。 */
  effectiveWired: "worker";
  capabilities: SandboxCapabilities;
  limits: string[];
};

const HONEST_LIMITS = [
  "worker_threads + vm is not OS process isolation",
  "agent() still reaches host-allocated tools",
  "subprocess/container modes are opt-in probes; full orchestrator SAB sync is worker-only until P2.1",
  "container mode requires a working docker CLI; no image is pulled implicitly",
] as const;

export function resolveOrchestratorSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): OrchestratorSandboxMode {
  const raw = String(env.DW_ORCHESTRATOR_SANDBOX ?? "worker").trim().toLowerCase();
  if (raw === "subprocess" || raw === "process" || raw === "fork") return "subprocess";
  if (raw === "container" || raw === "docker") return "container";
  return "worker";
}

/** 同步、便宜的 fork 能力陈述（Node 总能 spawn；此处恒 true，留给探测实测）。 */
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
      env: { PATH: process.env.PATH ?? "" },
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
 * 真实 subprocess 探针：子进程看不到父进程注入的 DW_PROBE_SECRET，
 * 且在独立临时 cwd 中跑。证明「能 fork + 剥环境」，不是编排器已隔离。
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
        env: {
          PATH: process.env.PATH ?? "",
          // 故意不传 DW_PROBE_SECRET；父进程可自带以证明剥离
          HOME: cwd,
        },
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

export async function buildOrchestratorSandboxPlan(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrchestratorSandboxPlan> {
  const requested = resolveOrchestratorSandboxMode(env);
  const capabilities = await probeSandboxCapabilities();
  return {
    requested,
    effectiveWired: "worker",
    capabilities,
    limits: [...HONEST_LIMITS],
  };
}

/**
 * 编排启动前：worker 直接通过；subprocess/container 先跑探针，
 * 然后 **拒绝** 启动（未接线），避免静默当 worker 跑。
 */
export async function assertOrchestratorSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrchestratorSandboxPlan> {
  const plan = await buildOrchestratorSandboxPlan(env);
  if (plan.requested === "worker") return plan;

  if (plan.requested === "subprocess") {
    await runSubprocessIsolationProbe();
    throw new WorkflowError(
      "provable dispatch P2: DW_ORCHESTRATOR_SANDBOX=subprocess probe passed, but orchestrator still requires worker_threads SharedArrayBuffer sync (not wired). Unset the env or set worker. Refusing silent downgrade.",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }

  // container
  if (!plan.capabilities.dockerAvailable) {
    throw new WorkflowError(
      `provable dispatch P2: DW_ORCHESTRATOR_SANDBOX=container but docker unavailable (${plan.capabilities.dockerDetail ?? "unknown"})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  throw new WorkflowError(
    "provable dispatch P2: DW_ORCHESTRATOR_SANDBOX=container — docker is available, but containerized orchestrator is not wired yet (no implicit image pull). Unset the env or set worker. Refusing silent downgrade.",
    WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
    { recoverable: false },
  );
}
