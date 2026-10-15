/**
 * Fail-closed 启动断言：无 gate / 无密封 / capsule 不匹配 → 禁止 agent()。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { readSealedPolicy, sealedPolicyExists } from "./seal.js";
import type { DispatchCapsule, TaskPolicy } from "./types.js";
import { findPolicy } from "./capsule.js";
import { pathsIncludePolicyGate } from "./paths.js";
import { sha256Json } from "./hash.js";
import { POLICY_GATE_MARKER } from "./marker.js";
import policyGateExtension from "./gate-extension.js";

export { POLICY_GATE_MARKER };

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
  const gate = resolve(gatePath);
  // 只用绝对路径相等；假 *policy-gate* 子串不算数。真 gate 必须在列表中。
  if (!pathsIncludePolicyGate(extensionPaths, gate)) {
    throw new WorkflowError(
      "provable dispatch: policy-gate extension not in subagentExtensionPaths (fail-closed)",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  if (!existsSync(gate) && !gate.startsWith("npm:")) {
    throw new WorkflowError(
      `provable dispatch: policy-gate extension missing at ${gate}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

/**
 * 启动探测：工厂必须挂上 tool_call，并设置 __dwPolicyGate 标记。
 * 证明的是「真 gate 模块会注册钩子」，再配合绝对路径进 loader。
 */
export function assertPolicyGateHandlersRegistered(): void {
  const recorded = new Map<string, number>();
  const mockPi = {
    on(event: string, _handler: unknown) {
      recorded.set(event, (recorded.get(event) ?? 0) + 1);
      return () => undefined;
    },
  } as unknown as ExtensionAPI & { __dwPolicyGate?: string };

  policyGateExtension(mockPi);

  if (mockPi.__dwPolicyGate !== POLICY_GATE_MARKER) {
    throw new WorkflowError(
      "provable dispatch: policy-gate marker missing after factory (fail-closed)",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  if (!recorded.has("tool_call")) {
    throw new WorkflowError(
      "provable dispatch: policy-gate did not register tool_call (fail-closed)",
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

export function assertSealedMatches(options: {
  sealPath: string;
  capsuleId: string;
  taskKey: string;
  policySha256?: string;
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
  if (options.policySha256) {
    const actual = sha256Json(sealed.policy);
    if (actual !== options.policySha256 || sealed.policySha256 !== options.policySha256) {
      throw new WorkflowError(
        `provable dispatch: sealed policy hash drift (fail-closed)`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
  }
}
