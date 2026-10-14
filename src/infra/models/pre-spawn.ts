import { WorkflowError, WorkflowErrorCode } from "../runtime/errors.js";
import type { ModelThinkingLevel } from "./spec.js";

/**
 * 宿主策略运行前，DW 如何得出该 agent 的模型意图。
 *
 * - explicit：脚本 `model` 或 agentType `model`
 * - tier：脚本 `tier` 且无显式 model
 * - phase：工作流 phase/meta 路由（`phases[].model` 或 `meta.model`）
 * - default：未标记的隐式中档路由（非用户钉死）
 * - session：无已解析规格；createAgentSession 将用会话默认
 */
export type ModelSource = "explicit" | "tier" | "phase" | "default" | "session";

/** 宿主策略决策所需的最小字段。不含 session/history。 */
export interface PreSpawnModelContext {
  requestedModel?: string;
  /** 独立的调用方/agent-type 选项；已选模型的后缀优先。 */
  requestedThinking?: ModelThinkingLevel;
  tier?: string;
  resolvedModel?: string;
  modelSource: ModelSource;
  label?: string;
}

export type PreSpawnModelDecision =
  | { action: "unchanged" }
  | { action: "use"; model: string }
  | { action: "reject"; reason: string };

export type PreSpawnModelResolver = (
  ctx: PreSpawnModelContext,
) => PreSpawnModelDecision | Promise<PreSpawnModelDecision>;

const PROCESS_RESOLVER_SLOT = Symbol.for("pi-dynamic-workflows.preSpawnModelResolver");

type ResolverSlot = { [PROCESS_RESOLVER_SLOT]?: PreSpawnModelResolver };

/** 进程级宿主策略。后写覆盖。传 `undefined` 清除。用 globalThis，使 src/dist 多份拷贝仍共享同一槽位。 */
export function setPreSpawnModelResolver(resolver: PreSpawnModelResolver | undefined): void {
  const g = globalThis as ResolverSlot;
  if (resolver) g[PROCESS_RESOLVER_SLOT] = resolver;
  else delete g[PROCESS_RESOLVER_SLOT];
}

export function getPreSpawnModelResolver(): PreSpawnModelResolver | undefined {
  return (globalThis as ResolverSlot)[PROCESS_RESOLVER_SLOT];
}

export function classifyModelSource(input: {
  model?: string;
  tier?: string;
  resolvedModel?: string;
  modelSource?: ModelSource;
}): ModelSource {
  if (input.modelSource) return input.modelSource;
  if (input.model) return "explicit";
  if (input.tier) return "tier";
  if (input.resolvedModel) return "default";
  return "session";
}

/**
 * 运行宿主策略。reject 与意外抛错绝不回退到会话/父模型——
 * 调用方之后不得再 createAgentSession。
 */
export async function applyPreSpawnModel(
  resolver: PreSpawnModelResolver,
  ctx: PreSpawnModelContext,
): Promise<PreSpawnModelDecision> {
  let decision: PreSpawnModelDecision;
  try {
    decision = await resolver(ctx);
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(
      error instanceof Error ? error.message : String(error),
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      {
        recoverable: false,
        agentLabel: ctx.label,
      },
    );
  }
  if (!decision || typeof decision !== "object" || typeof (decision as { action?: unknown }).action !== "string") {
    throw new WorkflowError("preSpawnModel returned an invalid decision", WorkflowErrorCode.AGENT_EXECUTION_ERROR, {
      recoverable: false,
      agentLabel: ctx.label,
    });
  }
  const action = (decision as { action: string }).action;
  if (action !== "unchanged" && action !== "use" && action !== "reject") {
    throw new WorkflowError(
      `preSpawnModel returned unknown action "${action}"`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      {
        recoverable: false,
        agentLabel: ctx.label,
      },
    );
  }
  if (decision.action === "reject") {
    throw new WorkflowError(
      decision.reason || "preSpawnModel rejected this agent spawn",
      WorkflowErrorCode.MODEL_SPAWN_REJECTED,
      {
        recoverable: false,
        agentLabel: ctx.label,
        details: { reason: decision.reason },
      },
    );
  }
  if (decision.action === "use" && (typeof decision.model !== "string" || !decision.model.trim())) {
    throw new WorkflowError(
      `Model "${String((decision as { model?: unknown }).model)}" not found. Use /workflows-models to choose an available model.`,
      WorkflowErrorCode.MODEL_NOT_FOUND,
      { recoverable: false, agentLabel: ctx.label },
    );
  }
  return decision;
}
