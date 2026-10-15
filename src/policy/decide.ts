/**
 * 密封 TaskPolicy 判定（Path A tool_call 与 Path B customTools 共用）。
 * 禁止在 gate / wrap 两处各自复制哈希钉扎与 emit 逻辑。
 */

import { evaluateToolCall } from "./enforce.js";
import { readSealedPolicy } from "./seal.js";
import { emitPolicyDenied, type PolicySealBinding } from "./bind.js";
import { sha256Json } from "./hash.js";
import type { PolicyDeniedEvent, SealedTaskPolicy } from "./types.js";

export type SealedToolDecision =
  | { allow: true }
  | { allow: false; reason: string; denied?: PolicyDeniedEvent };

export type VerifiedSealedPolicy =
  | { ok: true; sealed: SealedTaskPolicy }
  | { ok: false; reason: string };

/** 读密封并钉扎身份 + 哈希（fail-closed）。decide 与 tool-sandbox 共用。 */
export function loadVerifiedSealedPolicy(
  binding: PolicySealBinding,
  reasonPrefix: string,
): VerifiedSealedPolicy {
  let sealed: SealedTaskPolicy;
  try {
    sealed = readSealedPolicy(binding.sealPath);
  } catch (error) {
    return {
      ok: false,
      reason: `${reasonPrefix}: cannot read seal (${error instanceof Error ? error.message : error})`,
    };
  }
  if (sealed.capsuleId !== binding.capsuleId || sealed.taskKey !== binding.taskKey) {
    return { ok: false, reason: `${reasonPrefix}: seal identity mismatch (fail-closed)` };
  }
  const actualHash = sha256Json(sealed.policy);
  if (actualHash !== binding.policySha256 || sealed.policySha256 !== binding.policySha256) {
    return { ok: false, reason: `${reasonPrefix}: sealed policy hash drift (fail-closed)` };
  }
  return { ok: true, sealed };
}

export function evaluateSealedToolCall(options: {
  binding: PolicySealBinding | undefined;
  toolName: string;
  input: Record<string, unknown>;
  /**
   * Path A：无 binding → fail-closed（子会话应已绑定）。
   * Path B：无 binding → 放行（无 capsule 的旧路径；有 capsule 时 ALS/session 必有 binding）。
   */
  requireBinding: boolean;
  /** 拒绝文案前缀，如 `policy-gate` / `policy-path-b`。 */
  reasonPrefix: string;
}): SealedToolDecision {
  const { binding, toolName, input, requireBinding, reasonPrefix } = options;

  if (!binding) {
    if (requireBinding) {
      return {
        allow: false,
        reason: `${reasonPrefix}: no sealed TaskPolicy binding (fail-closed)`,
      };
    }
    return { allow: true };
  }

  const loaded = loadVerifiedSealedPolicy(binding, reasonPrefix);
  if (!loaded.ok) return { allow: false, reason: loaded.reason };
  const sealed = loaded.sealed;

  const decision = evaluateToolCall(sealed.policy, {
    toolName,
    input,
    cwd: binding.cwd,
    projectRoot: binding.projectRoot,
  });

  if (decision.allow) return { allow: true };

  const denied: PolicyDeniedEvent = {
    type: "policy.denied",
    capsuleId: sealed.capsuleId,
    taskKey: sealed.taskKey,
    cardId: sealed.cardId,
    reason: decision.reason,
    toolName,
    at: new Date().toISOString(),
  };
  emitPolicyDenied(denied);

  return {
    allow: false,
    reason: `policy.denied [${sealed.cardId}]: ${decision.reason}`,
    denied,
  };
}
