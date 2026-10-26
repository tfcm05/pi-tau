export type {
  DispatchCapsule,
  TaskPolicy,
  TaskBashMode,
  TaskNetMode,
  SealedTaskPolicy,
  PolicyDeniedEvent,
  ToolCallInspection,
} from "./types.js";
export { POLICY_GATE_MARKER } from "./marker.js";
export { sha256Text, sha256Json } from "./hash.js";
export { taskKeyForIndex, deriveTaskPolicies, tightResearchPolicy } from "./derive.js";
export {
  evaluateToolCall,
  isInherentNetworkTool,
  pathUnderRoots,
  isSensitivePath,
  extractBashPaths,
  extractBashWriteTargets,
  commandSubstTouchesSensitive,
  hasUnresolvedPathIndirection,
  extractShellDashCArgs,
  type PolicyDecision,
} from "./enforce.js";
export {
  runArtifactDir,
  sealedPolicyPath,
  safePolicyFileStem,
  writeSealedPolicy,
  readSealedPolicy,
  sealedPolicyExists,
} from "./seal.js";
export {
  issueCapsule,
  writeCapsule,
  readCapsule,
  loadCapsuleById,
  capsulePath,
  capsuleExists,
  findPolicy,
  capsuleArgsPointer,
  assertValidCapsuleId,
  listCapsuleFiles,
  findOrphanCapsuleIds,
  type IssueCapsuleInput,
  type CapsuleFileRow,
  type FindOrphanCapsuleIdsOpts,
  type FindOrphanCapsuleIdsResult,
} from "./capsule.js";
export {
  runWithPolicySeal,
  getActivePolicySeal,
  bindPolicySession,
  unbindPolicySession,
  resolvePolicySeal,
  onPolicyDenied,
  emitPolicyDenied,
  type PolicySealBinding,
} from "./bind.js";
export {
  assertCapsulePresent,
  assertTaskPolicy,
  assertGateExtensionConfigured,
  assertPolicyGateHandlersRegistered,
  assertSealedMatches,
} from "./assert.js";
export {
  resolvePolicyGateExtensionPath,
  capsulesDir,
  ensurePolicyGateOnPaths,
  isPolicyGatePath,
  pathsIncludePolicyGate,
} from "./paths.js";

export {
  policySidecarPath,
  appendPolicyDenied,
  readPolicyDenied,
} from "./journal.js";

export { prepareAgentPolicyGate } from "./prepare-agent.js";
export {
  assertPolicyGateLoadedByHostLoader,
  type LoaderProbeResult,
} from "./loader-probe.js";

export {
  scriptSha256Of,
  assertScriptRevOrConfirm,
  scriptPinFromArgs,
  type ScriptRevCheckInput,
} from "./script-rev.js";

export {
  journalHmacKeyPath,
  loadJournalHmacKey,
  ensureJournalHmacKey,
  loadOrCreateJournalHmacKey,
  macJournalLine,
  verifyJournalMac,
  signPolicyDenied,
  verifyPolicyDenied,
  canonicalDeniedLine,
  type DeniedVerifyStatus,
} from "./hmac.js";

export {
  wrapToolWithTaskPolicy,
  wrapToolsWithTaskPolicy,
  maybeWrapToolsForActiveSeal,
  isPathBWrapped,
  PATH_B_WRAP_MARKER,
  PATH_B_MILESTONE,
  PATH_B_CUSTOM_TOOLS_TODO,
} from "./path-b.js";

export { evaluateSealedToolCall, type SealedToolDecision } from "./decide.js";

export {
  sealBaseToolsOverride,
  coveredToolNames,
  installSealedToolSurfaceGuard,
  isSurfaceGuarded,
  surfaceDeniedReason,
  SURFACE_REGISTRY_SEAL_MARKER,
  type SealedBaseOverride,
  type SealedSurfaceReport,
  type LooseAgentTool,
} from "./tool-surface.js";

export {
  resolveToolSandboxMode,
  assertToolsDoNotShadowSandbox,
  assertBaseOverrideDoesNotShadowSandbox,
  assertNoUnconfinedHostFsTools,
  assertToolSandboxReady,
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
  UNCONFINED_HOST_FS_TOOL_NAMES,
  realpathLoose,
  SANDBOXED_TOOL_NAMES,
  type ToolSandboxMode,
  type ActiveToolSandboxMode,
  type ToolSandboxContext,
} from "./tool-sandbox.js";
export { loadVerifiedSealedPolicy, type VerifiedSealedPolicy } from "./decide.js";

export {
  listDockerSandboxContainers,
  pruneDockerSandboxContainers,
  DOCKER_SANDBOX_LABEL_FILTER,
  DOCKER_SANDBOX_PS_FORMAT,
  type DockerSandboxListResult,
} from "./docker-diagnose.js";

export { ToolGuard } from "./tool-guard.js";

export {
  verifyPlanPin,
  verifyPlanPinHashes,
  type VerifyPlanPinInput,
  type VerifyPlanPinResult,
  type VerifyPlanPinOk,
  type VerifyPlanPinFail,
} from "./verify-plan-pin.js";
