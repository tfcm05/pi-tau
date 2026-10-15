/**
 * Fail-closed 启动断言：无 gate / 无密封 / capsule 不匹配 → 禁止 agent()。
 */

import { existsSync } from "node:fs";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { readSealedPolicy, sealedPolicyExists } from "./seal.js";
import type { DispatchCapsule, TaskPolicy } from "./types.js";
import { findPolicy } from "./capsule.js";

export const POLICY_GATE_MARKER = "pi-dynamic-workflows-policy-gate";

export function assertCapsulePresent(
  capsule: DispatchCapsule | null | undefined,
  context: string,
): asserts capsule is DispatchCapsule {
  if (!capsule || !capsule.capsuleId || !Array.isArray(capsule.policies)) {
    throw new WorkflowError(
      `provable dispatch: missing DispatchCapsule (${context})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

export function assertTaskPolicy(
  capsule: DispatchCapsule,
  taskKey: string,
): TaskPolicy {
  const policy = findPolicy(capsule, taskKey);
  if (!policy) {
    throw new WorkflowError(
      `provable dispatch: no TaskPolicy for taskKey="${taskKey}" in capsule ${capsule.capsuleId}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  return policy;
}

export function assertGateExtensionConfigured(extensionPaths: string[] | undefined, gatePath: string): void {
  const paths = extensionPaths ?? [];
  const ok = paths.some((p) => p === gatePath || p.includes("policy-gate"));
  if (!ok) {
    throw new WorkflowError(
      "provable dispatch: policy-gate extension not in subagentExtensionPaths (fail-closed)",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  if (!existsSync(gatePath) && !gatePath.startsWith("npm:")) {
    throw new WorkflowError(
      `provable dispatch: policy-gate extension missing at ${gatePath}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

export function assertSealedMatches(options: {
  sealPath: string;
  capsuleId: string;
  taskKey: string;
}): void {
  if (!sealedPolicyExists(options.sealPath)) {
    throw new WorkflowError(
      `provable dispatch: sealed policy missing at ${options.sealPath}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  const sealed = readSealedPolicy(options.sealPath);
  if (sealed.capsuleId !== options.capsuleId) {
    throw new WorkflowError(
      `provable dispatch: capsuleId mismatch (seal=${sealed.capsuleId}, run=${options.capsuleId})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  if (sealed.taskKey !== options.taskKey) {
    throw new WorkflowError(
      `provable dispatch: taskKey mismatch (seal=${sealed.taskKey}, call=${options.taskKey})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}
