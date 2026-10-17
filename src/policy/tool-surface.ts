/**
 * Path B 旁路收口：密封期间模型可调用的工具面必须是「已包装表」的子集。
 *
 * 覆盖：
 * - registerTool / 宿主 MCP / 未包装内置：agent 循环最前面的 `beforeToolCall` 守卫按**注册名**
 *   fail-closed 拒绝（不在已包装表里就 block），并尽力从 active 列表摘除。
 *   「已包装」只认 customTools 里通过 `isPathBWrapped` 的项；若会话能给出注册表定义，
 *   还要求注册表里该名字对应的定义本身带包装标记，否则从覆盖集合剔除。
 * - 嵌套 `ctx.executeTool`：session 私有 `_beforeToolCall` 与顶层共用同一面判定；
 *   同时给注册表里未覆盖工具的 `execute` 包一层表面拒绝（注册表层，嵌套跳过 hook 时仍拦）。
 * - `baseToolsOverride`：**不进覆盖集合**。pi SDK 1.2.0–1.3.0 的 `createAgentSession` 不转发该字段
 *   （内置 bash 照旧 active、未包装）；按名字信任它会骗过守卫。`sealBaseToolsOverride` 只对会转发
 *   该字段的宿主工厂有意义（包装 + 固定名字）；这类宿主上同名工具若不在已包装 customTools 里，
 *   仍会被守卫拒绝（fail-closed）。
 *
 * 限制：
 * - 注册表复核：缺 `getToolDefinition`、或 covered 名未注册 → **抛错 fail-closed**（不再 warn 后退回按名字信任）。
 *   报告字段 `registryUnconfirmed` 仅在抛错前填充，供错误信息使用。
 * - 宿主代码直接持有的原始 ToolDefinition 引用不受约束（非模型 / 非 ctx.executeTool 路径）。
 * - 已覆盖工具的 Path B 挂在 **definition.execute** 链上；注册表里的 AgentTool 本身无包装标记。宿主若替换 registry 同名 `execute`，表面守卫仍放行该名（与热重载冲注册表同族）。
 * - 守卫只判「是否在已包装面内」；内容级判定仍由 Path A/B 的 evaluateSealedToolCall 负责。
 * - 扩展热重载若重建 `_toolRegistry`，注册表密封层会被冲掉；`_beforeToolCall` 钩子仍在。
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
 * 包装 baseToolsOverride：判定名固定成 record key（防 key=bash 而 tool.name=noop 的错位）。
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
  /** pi AgentSession：嵌套 ctx.executeTool 走此钩子，不经 agent.beforeToolCall。 */
  _beforeToolCall?: (context: any, parentToolCallId?: string) => Promise<unknown>;
  _executeNestedToolCall?: (...args: unknown[]) => unknown;
  _toolRegistry?: Map<string, LooseAgentTool>;
};

const guardedAgents = new WeakSet<object>();

/** 注册表 AgentTool 上的表面密封标记（防双包）。 */
export const SURFACE_REGISTRY_SEAL_MARKER = "__dwSurfaceRegistrySealed" as const;

/** 已密封的 execute 函数身份（不只信标记位，防只贴标记不换 execute）。 */
const sealedRegistryExecutes = new WeakSet<(...args: any[]) => any>();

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

function surfaceDeniedToolResult(reason: string) {
  return {
    content: [{ type: "text" as const, text: reason }],
    details: { error: reason, pathBSurface: true },
    isError: true as const,
  };
}

export interface SealedSurfaceReport {
  /** 已从 active 列表摘除的工具名（守卫仍是硬闸）。 */
  deactivated: string[];
  /** 未能做注册表复核的 covered 名（会话无 getToolDefinition，或该名字未注册）；退回按 customTools 名字信任。 */
  registryUnconfirmed: string[];
  /** 是否已挂钩 session._beforeToolCall（嵌套 ctx.executeTool）。 */
  nestedHooked: boolean;
  /** 已在 _toolRegistry 上包表面拒绝的工具名。 */
  registrySealed: string[];
}

function assertSurfaceAllowed(covered: ReadonlySet<string>, binding: PolicySealBinding, name: unknown): { block: true; reason: string } | undefined {
  if (typeof name !== "string" || !covered.has(name)) {
    const reason = emitSurfaceDenied(binding, typeof name === "string" ? name : "<unknown>");
    return { block: true, reason };
  }
  return undefined;
}

/**
 * 嵌套路径：pi 的 ctx.executeTool → session._beforeToolCall，不读 agent.beforeToolCall。
 * 有嵌套执行能力却钩不上 → fail-closed。
 */
function installNestedBeforeToolCallHook(
  session: GuardableSession,
  covered: ReadonlySet<string>,
  binding: PolicySealBinding,
): boolean {
  const canNest = typeof session._executeNestedToolCall === "function";
  const original = session._beforeToolCall;
  if (typeof original !== "function") {
    if (canNest) {
      throw new WorkflowError(
        "provable dispatch P4: session can nest executeTool but has no _beforeToolCall to hook (fail-closed)",
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { recoverable: false },
      );
    }
    return false;
  }
  let inner: (context: any, parentToolCallId?: string) => Promise<unknown> = original.bind(session);
  const guard = async (context: any, parentToolCallId?: string) => {
    const blocked = assertSurfaceAllowed(covered, binding, context?.toolCall?.name);
    if (blocked) return blocked;
    return inner(context, parentToolCallId);
  };
  try {
    Object.defineProperty(session, "_beforeToolCall", {
      configurable: false,
      enumerable: false,
      get: () => guard,
      set: (next: GuardableSession["_beforeToolCall"]) => {
        if (typeof next === "function") {
          inner = next.bind(session);
        }
      },
    });
  } catch (error) {
    throw new WorkflowError(
      `provable dispatch P4: cannot install nested _beforeToolCall accessor (${error instanceof Error ? error.message : String(error)}; fail-closed)`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }
  return true;
}

/**
 * 注册表层：未覆盖工具的 AgentTool.execute 包表面拒绝。
 * 嵌套若绕过 beforeToolCall，或拿到注册表里的未包装引用，仍 fail-closed。
 * 正式 AgentSession 缺 _toolRegistry → fail-closed；单元测试假会话无此字段则跳过。
 */
function sealUncoveredRegistryTools(
  session: GuardableSession,
  covered: ReadonlySet<string>,
  binding: PolicySealBinding,
): string[] {
  const registry = session._toolRegistry;
  const looksLikeAgentSession = typeof session._executeNestedToolCall === "function";
  if (!(registry instanceof Map)) {
    if (looksLikeAgentSession) {
      throw new WorkflowError(
        "provable dispatch P4: AgentSession has no _toolRegistry Map to seal (fail-closed)",
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { recoverable: false },
      );
    }
    return [];
  }
  const sealed: string[] = [];
  for (const [name, tool] of registry.entries()) {
    if (covered.has(name)) continue;
    if (!tool || typeof tool.execute !== "function") {
      throw new WorkflowError(
        `provable dispatch P4: uncovered tool "${name}" in registry has no execute (fail-closed)`,
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { recoverable: false },
      );
    }
    if (tool[SURFACE_REGISTRY_SEAL_MARKER] === true && sealedRegistryExecutes.has(tool.execute)) {
      sealed.push(name);
      continue;
    }
    const deniedExecute = async () => {
      const reason = emitSurfaceDenied(binding, name);
      return surfaceDeniedToolResult(reason);
    };
    sealedRegistryExecutes.add(deniedExecute);
    registry.set(name, {
      ...tool,
      [SURFACE_REGISTRY_SEAL_MARKER]: true,
      execute: deniedExecute,
    });
    sealed.push(name);
  }
  return sealed;
}

/**
 * 会话创建后、prompt 前调用。缺 `session.agent` 或装不上守卫 → 抛错（fail-closed）。
 * 守卫经 accessor 安装：之后任何人对 `agent.beforeToolCall` 的赋值只会替换内层 hook，
 * 不会摘掉守卫。正式 AgentSession 上还会用非 configurable accessor 钩 `_beforeToolCall` 并密封未覆盖注册表项。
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
  if (typeof s.getToolDefinition !== "function") {
    if (covered.size) {
      throw new WorkflowError(
        `provable dispatch P3: tool-surface guard requires session.getToolDefinition to confirm sealed tools [${[...covered].join(", ")}] (fail-closed)`,
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        { recoverable: false },
      );
    }
  } else {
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
  }
  if (registryUnconfirmed.length) {
    throw new WorkflowError(
      `provable dispatch P3: tool-surface guard cannot confirm registry tools [${registryUnconfirmed.join(", ")}] (getToolDefinition missing or unregistered; fail-closed)`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }
  let inner = agent.beforeToolCall;

  const guard = async (context: any, signal?: AbortSignal) => {
    const blocked = assertSurfaceAllowed(covered, binding, context?.toolCall?.name);
    if (blocked) return blocked;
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

  const nestedHooked = installNestedBeforeToolCallHook(s, covered, binding);
  const registrySealed = sealUncoveredRegistryTools(s, covered, binding);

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
    // 摘除是尽力而为；硬闸是上面的守卫与注册表密封。
  }
  return { deactivated, registryUnconfirmed, nestedHooked, registrySealed };
}

export function isSurfaceGuarded(session: unknown): boolean {
  const agent = (session as GuardableSession | undefined)?.agent;
  return Boolean(agent && typeof agent === "object" && guardedAgents.has(agent));
}
