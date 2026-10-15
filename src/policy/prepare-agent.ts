/**
 * agent() 启动前：写密封 → 断言 gate → 返回 binding（fail-closed）。
 */

import {
  assertGateExtensionConfigured,
  assertSealedMatches,
  assertTaskPolicy,
} from "./assert.js";
import type { DispatchCapsule } from "./types.js";
import { writeSealedPolicy } from "./seal.js";
import { ensurePolicyGateOnPaths, resolvePolicyGateExtensionPath } from "./paths.js";
import type { PolicySealBinding } from "./bind.js";
import { workflowProjectPaths } from "../infra/persistence/paths.js";

export function prepareAgentPolicyGate(options: {
  capsule: DispatchCapsule;
  taskKey: string;
  runId: string;
  cwd: string;
  projectRoot: string;
  subagentExtensionPaths?: string[];
}): { binding: PolicySealBinding; extensionPaths: string[] } {
  const policy = assertTaskPolicy(options.capsule, options.taskKey);
  const extensionPaths = ensurePolicyGateOnPaths(options.subagentExtensionPaths);
  const gatePath = resolvePolicyGateExtensionPath();
  assertGateExtensionConfigured(extensionPaths, gatePath);

  const runsDir = workflowProjectPaths(options.projectRoot).runsDir;
  const sealPath = writeSealedPolicy({
    runsDir,
    runId: options.runId,
    capsuleId: options.capsule.capsuleId,
    scriptSha256: options.capsule.script.scriptSha256,
    policy,
  });
  assertSealedMatches({
    sealPath,
    capsuleId: options.capsule.capsuleId,
    taskKey: options.taskKey,
  });

  return {
    extensionPaths,
    binding: {
      sealPath,
      capsuleId: options.capsule.capsuleId,
      taskKey: options.taskKey,
      cardId: policy.cardId,
      runId: options.runId,
      cwd: options.cwd,
      projectRoot: options.projectRoot,
    },
  };
}
