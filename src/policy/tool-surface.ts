/**
 * P3 Path B 旁路收口：密封期间模型可调用的工具面必须是「已包装表」的子集。
 *
 * 覆盖：
 * - registerTool / 宿主 MCP / 未包装内置：agent 循环最前面的 `beforeToolCall` 守卫按**注册名**
 *   fail-closed 拒绝（不在已包装表里就 block），并尽力从 active 列表摘除。
 *   「已包装」只认 customTools 里通过 `isPathBWrapped` 的项；若会话能给出注册表定义，
 *   还要求注册表里该名字对应的定义本身带包装标记，否则从覆盖集合剔除。
 * - `baseToolsOverride`：**不进覆盖集合**。pi SDK 1.2.0 的 `createAgentSession` 不转发该字段
 *   （内置 bash 照旧 active、未包装）；按名字信任它会骗过守卫。`sealBaseToolsOverride` 只对会转发
 *   该字段的宿主工厂有意义（包装 + 钉名）；这类宿主上同名工具若不在已包装 customTools 里，
 *   仍会被守卫拒绝（fail-closed，宁可误拒）。
 *
 * 已知上限（以下均未证明）：
 * - 注册表复核在会话缺 `getToolDefinition` 或该名字未注册时被跳过（`console.warn` + 报告
 *   `registryUnconfirmed`），此时退回「仅按已包装 customTools 名字信任」。
 * - 守卫挂在 `session.agent.beforeToolCall`；`ctx.executeTool` 嵌套调用走 session 私有
 *   `_beforeToolCall`，不经此处——嵌套目标若是已包装工具仍被 Path B 拦，MCP/registerTool 嵌套目标会漏过。
 * - 宿主代码直接持有的原始 ToolDefinition 引用不受约束（非模型调用）。
 * - 守卫只判「是否在已包装面内」；内容级判定仍由 Path A/B 的 evaluateSealedToolCall 负责。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { emitPolicyDenied, type PolicySealBinding } from "./bind.js";
import { isPathBWrapped, wrapToolWithTaskPolicy } from "./path-b.js";
import type { PolicyDeniedEvent } from "./types.js";

type AnyTool = ToolDefinition<any, any, any>;

/** AgentTool 的最小结构（baseToolsOverride 的值）。 */
export interface LooseAgentTool {
  name: string;
  execute: (...args: any[]) => Promise<any>;
  [key: string]: unknown;
}

export interface SealedBaseOverride {
  tools: Record<string, LooseAgentTool>;
  names: string[];
}

/**
 * 包装 baseToolsOverride：判定名钉成 record key（防 key=bash 而 tool.name=noop 的错位）。
 * 空/缺省 → undefined（调用方不写该键）。
 */
export function sealBaseToolsOverride(
  override: Record<string, LooseAgentTool> | undefined,
  binding: PolicySealBinding,
): SealedBaseOverride | undefined {
  if (!override) return undefined;
  const entries = Object.entries(override);
  const tools: Record<string, LooseAgentTool> = {};
  for (const [key, tool] of entries) {
    if (!tool || typeof tool.execute !== "function") {
      throw new WorkflowError(
        `provable dispatch P3: baseToolsOverride["${key}"] has no execute (fail-closed)`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    tools[key] = wrapToolWithTaskPolicy(tool as unknown as AnyTool, {
      pinnedBinding: binding,
      toolName: key,
    }) as unknown as LooseAgentTool;
  }
  return { tools, names: Object.keys(tools) };
}

/** 已包装 customTools 的注册名集合（未包装的不算覆盖；不含 baseToolsOverride 键）。 */
export function coveredToolNames(wrapped: readonly AnyTool[]): Set<string> {
  const out = new Set<string>();
  for (const t of wrapped) {
    if (isPathBWrapped(t)) out.add(t.name);
  }
  return out;
}

type GuardableAgent = {
  beforeToolCall?: (context: any, signal?: AbortSignal) => Promise<unknown>;
};

type GuardableSession = {
  agent?: unknown;
  getToolDefinition?: (name: string) => unknown;
  getActiveToolNames?: () => string[];
  setActiveToolsByName?: (names: string[]) => void;
};

const guardedAgents = new WeakSet<object>();

export function surfaceDeniedReason(binding: PolicySealBinding, toolName: string): string {
  return `policy.denied [${binding.cardId}]: tool "${toolName}" is outside the sealed customTools surface (registerTool/MCP/base override not wrapped; fail-closed)`;
}

function emitSurfaceDenied(binding: PolicySealBinding, toolName: string): string {
  const reason = surfaceDeniedReason(binding, toolName);
  const event: PolicyDeniedEvent = {
    type: "policy.denied",
    capsuleId: binding.capsuleId,
    taskKey: binding.taskKey,
    cardId: binding.cardId,
    reason: `policy-surface: ${toolName} not in wrapped customTools`,
    toolName,
    at: new Date().toISOString(),
  };
  emitPolicyDenied(event);
  return reason;
}

export interface SealedSurfaceReport {
  /** 已从 active 列表摘除的工具名（守卫仍是硬闸）。 */
  deactivated: string[];
  /** 未能做注册表复核的 covered 名（会话无 getToolDefinition，或该名字未注册）；退回按 customTools 名字信任。 */
  registryUnconfirmed: string[];
}

/**
 * 会话创建后、prompt 前调用。缺 `session.agent` 或装不上守卫 → 抛错（fail-closed）。
 * 守卫经 accessor 安装：之后任何人对 `agent.beforeToolCall` 的赋值只会替换内层 hook，
 * 不会摘掉守卫。
 */
export function installSealedToolSurfaceGuard(
  session: unknown,
  options: { binding: PolicySealBinding; covered: ReadonlySet<string> },
): SealedSurfaceReport {
  const s = session as GuardableSession;
  const agent = s?.agent as (GuardableAgent & object) | undefined;
  if (!agent || typeof agent !== "object") {
    throw new WorkflowError(
      "provable dispatch P3: cannot install tool-surface guard (session.agent missing; fail-closed)",
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }
  if (guardedAgents.has(agent)) {
    throw new WorkflowError(
      "provable dispatch P3: tool-surface guard already installed on this agent (a cached/reused session cannot be re-guarded; create a fresh session per agent())",
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }

  const { binding } = options;
  const covered = new Set(options.covered);
  // 注册表确认：会话里该名字的定义若不是已包装对象（被别的来源顶替），不再信任该名字。
  const registryUnconfirmed: string[] = [];
  if (typeof s.getToolDefinition === "function") {
    for (const name of [...covered]) {
      let def: unknown;
      try {
        def = s.getToolDefinition(name);
      } catch {
        def = undefined;
      }
      if (def === undefined) registryUnconfirmed.push(name);
      else if (!isPathBWrapped(def)) covered.delete(name);
    }
  } else {
    registryUnconfirmed.push(...covered);
  }
  if (registryUnconfirmed.length) {
    // 复核被跳过：只剩「customTools 里包装过」这一层信任。可见，不静默。
    console.warn(
      `[workflow] 密封运行：工具面守卫无法用会话注册表复核 ${registryUnconfirmed.join(", ")}（getToolDefinition 缺失或该名字未注册）；退回仅按已包装 customTools 名字信任`,
    );
  }
  let inner = agent.beforeToolCall;

  const guard = async (context: any, signal?: AbortSignal) => {
    const name = context?.toolCall?.name;
    if (typeof name !== "string" || !covered.has(name)) {
      const reason = emitSurfaceDenied(binding, typeof name === "string" ? name : "<unknown>");
      return { block: true, reason };
    }
    return inner ? inner(context, signal) : undefined;
  };

  try {
    Object.defineProperty(agent, "beforeToolCall", {
      configurable: false,
      enumerable: true,
      get: () => guard,
      set: (next: GuardableAgent["beforeToolCall"]) => {
        inner = next;
      },
    });
  } catch (error) {
    throw new WorkflowError(
      `provable dispatch P3: cannot install tool-surface guard (${error instanceof Error ? error.message : String(error)}; fail-closed)`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }
  guardedAgents.add(agent);

  const deactivated: string[] = [];
  try {
    const active = s.getActiveToolNames?.();
    if (Array.isArray(active) && typeof s.setActiveToolsByName === "function") {
      const keep = active.filter((n) => covered.has(n));
      if (keep.length !== active.length) {
        deactivated.push(...active.filter((n) => !covered.has(n)));
        s.setActiveToolsByName(keep);
      }
    }
  } catch {
    // 摘除是尽力而为；硬闸是上面的守卫。
  }
  return { deactivated, registryUnconfirmed };
}

export function isSurfaceGuarded(session: unknown): boolean {
  const agent = (session as GuardableSession | undefined)?.agent;
  return Boolean(agent && typeof agent === "object" && guardedAgents.has(agent));
}
