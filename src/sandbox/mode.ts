/**
 * 编排沙箱模式解析（worker / subprocess / container）。纯配置读取，不探测能力。
 */

export type OrchestratorSandboxMode = "worker" | "subprocess" | "container";

export function resolveOrchestratorSandboxMode(
  env: NodeJS.ProcessEnv = process.env,
): OrchestratorSandboxMode {
  const raw = String(env.DW_ORCHESTRATOR_SANDBOX ?? "worker").trim().toLowerCase();
  if (raw === "subprocess" || raw === "process" || raw === "fork") return "subprocess";
  if (raw === "container" || raw === "docker") return "container";
  return "worker";
}

export function resolveOrchestratorSelection(env: NodeJS.ProcessEnv = process.env) {
  const mode = resolveOrchestratorSandboxMode(env);
  return { mode, ...(mode === "container" && { image: env.DW_ORCHESTRATOR_DOCKER_IMAGE ?? "node:20-bookworm-slim" }) };
}
