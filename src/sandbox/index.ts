/**
 * 沙箱层（底层）：Docker 原语、敏感 env 名单、Worker 限制。
 *
 * 纯执行后端原语，不依赖 permission / workflow / goal 的语义，只被它们调用。
 *
 * 当前会话的沙箱策略（`session-policy.ts`）归本模块所有；不依赖 permission / workflow / goal 的语义。
 */

export { SandboxError } from "./errors.js";
export {
  buildOrchestratorChildEnv,
  dockerClientEnv,
  isExactOrPrefixSensitiveEnvKey,
  isSensitiveEnvKey,
} from "./shared.js";
export {
  dockerEnsureGone,
  dockerImageExistsLocally,
  dockerKillAndRm,
  probeDockerAvailable,
  type SpawnLike,
} from "./docker.js";
export {
  SCRIPT_WORKER_RESOURCE_LIMITS,
  buildScriptWorkerOptions,
  type BuildScriptWorkerOptionsExtras,
} from "./limits.js";
export {
  listDockerSandboxContainers,
  pruneDockerSandboxContainers,
  DOCKER_SANDBOX_LABEL_FILTER,
  DOCKER_SANDBOX_PS_FORMAT,
  type DockerSandboxListResult,
} from "./docker-diagnose.js";
export { isSensitivePath } from "./sensitive-path.js";
export {
  resolveToolSandboxImage,
  assertSandboxReadPath,
  assertToolSandboxReady,
  confineReadOnlyToolDefinitions,
  createToolSandboxContext,
  createSandboxedBashOperations,
  createConfinedReadOperations,
  createConfinedWriteOperations,
  createConfinedEditOperations,
  buildSandboxCodingToolOptions,
  buildToolContainerArgs,
  computeContainerMounts,
  computeContainerMountsAsync,
  findProtectedEntries,
  findProtectedEntriesAsync,
  realpathLoose,
  type ToolSandboxMode,
  type ActiveToolSandboxMode,
  type ToolSandboxContext,
  type SandboxBoundary,
} from "./tool-sandbox.js";
export { markWebTool, isWebTool } from "./web-tools.js";
export {
  MAIN_SESSION_SANDBOX_TOOL_NAMES,
  createMainSessionSandboxTools,
  registerMainSessionSandbox,
  type MainSessionSandboxToolName,
} from "./main-session.js";
export { registerSandboxCommand } from "./command.js";
export {
  createSandboxPolicyStore,
  normalizeSandboxPolicy,
  defaultSandboxPolicy,
  type SandboxMode,
  type SandboxNetMode,
  type SandboxBashMode,
  type SandboxPolicy,
  type SandboxPolicyStore,
} from "./session-policy.js";
export {
  resolveWorkspaceBoundary,
  type WorkspaceBoundary,
  type WorkspaceBoundaryDeclaration,
  type WorkspaceDirectory,
} from "./workspace.js";
