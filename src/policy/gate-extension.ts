/**
 * 子代理 Policy Gate（路径 A）：经 subagentExtensionPaths 加载。
 * 只读密封 TaskPolicy；越权 → { block, reason } + emitPolicyDenied。
 * 绑定：ALS 优先，否则 ctx.sessionManager.getSessionId() → bySession。
 */

import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { evaluateToolCall } from "./enforce.js";
import { readSealedPolicy } from "./seal.js";
import { emitPolicyDenied, resolvePolicySeal } from "./bind.js";
import { POLICY_GATE_MARKER } from "./marker.js";
import { sha256Json } from "./hash.js";

function inputRecord(event: ToolCallEvent): Record<string, unknown> {
  return (event.input ?? {}) as Record<string, unknown>;
}

function sessionIdFromCtx(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

export default function policyGateExtension(pi: ExtensionAPI): void {
  (pi as unknown as { __dwPolicyGate?: string }).__dwPolicyGate = POLICY_GATE_MARKER;

  pi.on(
    "tool_call",
    async (event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> => {
      const sessionId = sessionIdFromCtx(ctx);
      const binding = resolvePolicySeal(sessionId);
      if (!binding) {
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

      // 内存 binding 钉扎：磁盘密封被改写则拒（chmod 只是纵深）
      const actualHash = sha256Json(sealed.policy);
      if (actualHash !== binding.policySha256 || sealed.policySha256 !== binding.policySha256) {
        return {
          block: true,
          reason: "policy-gate: sealed policy hash drift (fail-closed)",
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
    },
  );
}
