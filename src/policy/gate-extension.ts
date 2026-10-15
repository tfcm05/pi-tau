/**
 * 子代理 Policy Gate（路径 A）：经 subagentExtensionPaths 加载。
 * 只读密封 TaskPolicy；越权 → { block, reason } + emitPolicyDenied。
 */

import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { evaluateToolCall } from "./enforce.js";
import { readSealedPolicy } from "./seal.js";
import { emitPolicyDenied, resolvePolicySeal } from "./bind.js";
import { POLICY_GATE_MARKER } from "./assert.js";

function inputRecord(event: ToolCallEvent): Record<string, unknown> {
  return (event.input ?? {}) as Record<string, unknown>;
}

export default function policyGateExtension(pi: ExtensionAPI): void {
  // 可探测标记：启动断言 / 测试用
  (pi as unknown as { __dwPolicyGate?: string }).__dwPolicyGate = POLICY_GATE_MARKER;

  pi.on("tool_call", async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
    const binding = resolvePolicySeal();
    if (!binding) {
      // fail-closed：有扩展但无密封绑定 = 拒绝（避免「以为有闸」）
      return {
        block: true,
        reason: "policy-gate: no sealed TaskPolicy binding (fail-closed)",
      };
    }

    let sealed;
    try {
      sealed = readSealedPolicy(binding.sealPath);
    } catch (error) {
      return {
        block: true,
        reason: `policy-gate: cannot read seal (${error instanceof Error ? error.message : error})`,
      };
    }

    if (sealed.capsuleId !== binding.capsuleId || sealed.taskKey !== binding.taskKey) {
      return {
        block: true,
        reason: "policy-gate: seal identity mismatch (fail-closed)",
      };
    }

    const decision = evaluateToolCall(sealed.policy, {
      toolName: event.toolName,
      input: inputRecord(event),
      cwd: binding.cwd,
      projectRoot: binding.projectRoot,
    });

    if (decision.allow) return undefined;

    const denied = {
      type: "policy.denied" as const,
      capsuleId: sealed.capsuleId,
      taskKey: sealed.taskKey,
      cardId: sealed.cardId,
      reason: decision.reason,
      toolName: event.toolName,
      at: new Date().toISOString(),
    };
    emitPolicyDenied(denied);

    return { block: true, reason: `policy.denied [${sealed.cardId}]: ${decision.reason}` };
  });
}
