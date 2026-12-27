/**
 * workflow 子代理的工具面与运行期权限门。
 *
 * - 工具暴露由 workflow agent 配置（工具列表/排除项/系统工具）与沙箱边界档位决定，
 *   permission 规则不参与工具面的裁剪（模型能看到哪些工具由 workflow agent 决定）。
 * - 访问范围由 sandbox 边界负责（bash / write / net 档位与真实路径约束）。
 * - permission 只作用于已暴露工具的行为：runner 给装配后的 customTools 套运行期权限门，
 *   并用宿主 `tool_call` 钩子覆盖扩展工具；按真实参数判定 `path` / `commandPattern` /
 *   `commandPaths`。子代理没有询问通道，`ask` 按拒绝处理；规则语义与主会话一致——
 *   没命中就放行；`deny` 拦掉；`allow` 不放宽沙箱/worktree 边界。
 * - 装配期（runner）按边界挑选工具；派发时记下的工具面观测（`observeToolSurface`）
 *   又供执行边界展示直接读——同一份结论，不在别处重新派生。
 */

import { evaluateRules, ruleTargetFor, type PermissionRule } from "../../permission/index.js";
import type { SandboxBashMode, SandboxNetMode } from "../../sandbox/session-policy.js";
import type { AgentToolSurfaceObservation } from "../infra/runtime/snapshot.js";
import type { ActiveToolSandboxMode } from "../../sandbox/tool-sandbox.js";
import { boundaryError } from "../infra/runtime/tool-backend.js";

/** shell 工具：bash 档位为 deny 就不装配。 */
const SHELL_TOOL_NAMES: readonly string[] = ["bash"];
/** 写类工具：可写根为空就不装配（边界不给写根，写了也进不去）。 */
const WRITE_TOOL_NAMES: readonly string[] = ["write", "edit"];
/** 文件类工具：执行边界的「文件工具」一行按其中是否有可用项判定（含只读检索）。 */
const FILE_TOOL_NAMES: readonly string[] = ["read", "write", "edit", "grep", "find", "ls"];

export interface ToolSurfaceBoundary {
  /** shell 档位（来自当前会话沙箱策略；未配置时是紧默认）。 */
  bash: SandboxBashMode;
  /** 联网档位。 */
  net: SandboxNetMode;
  /** 边界是否给出可写根。 */
  writable: boolean;
}
/** 可以与运行期权限门组合的最小工具形状。 */
export interface PermissionGatedTool {
  name: string;
  execute(toolCallId: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any): Promise<any>;
}

/** 按工具名与真实参数判定一条调用是否应被拒绝；子代理没有询问通道，ask 同样拒绝。 */
export function permissionDenial(
  toolName: string,
  input: Record<string, unknown>,
  rules: readonly PermissionRule[],
  cwd: string,
): string | undefined {
  const decision = evaluateRules(rules, ruleTargetFor(toolName, input, cwd));
  if (decision.action !== "deny" && decision.action !== "ask") return undefined;
  const why = decision.reason ? `：${decision.reason}` : "";
  const action = decision.action === "ask" ? "需要确认（子代理没有询问通道，按拒绝处理）" : "拒绝";
  return `rule ${decision.ruleId}${why} ${action} ${toolName}`;
}

/**
 * 给已暴露的子代理工具套上每次调用的权限判定：模型给出真实参数后，
 * 按 path / commandPattern / commandPaths 判定；`deny` 与 `ask` 都抛错阻止调用。
 */
export function wrapToolsWithPermissionGate<T extends PermissionGatedTool>(
  tools: readonly T[],
  getRules: () => readonly PermissionRule[],
  cwd: string,
): T[] {
  return tools.map((tool) => {
    const original = tool.execute.bind(tool);
    return {
      ...tool,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const input = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
        const denial = permissionDenial(tool.name, input, getRules(), cwd);
        if (denial) throw new Error(denial);
        return original(toolCallId, params, signal, onUpdate, ctx);
      },
    } as T;
  });
}

/** `tool_call` 钩子可拦截的最小上下文（宿主 SDK 的 beforeToolCall 形状）。 */
export interface PermissionToolCallContext {
  toolCall?: { name?: string };
  args?: unknown;
}

export interface PermissionToolCallResult {
  block?: boolean;
  reason?: string;
}

/**
 * 用宿主 `tool_call` 钩子覆盖所有不在 customTools 里、但已暴露给模型的工具（如子代理扩展注册的工具，
 * 含经 `ctx.executeTool` 的嵌套调用）。先执行原有钩子（扩展可先拦截/改写参数），再按最终参数判定；
 * 已在 customTools 里由包装门处理的工具跳过。
 */
export function wrapBeforeToolCallWithPermissionGate<C extends PermissionToolCallContext>(
  previous: ((context: C, ...rest: any[]) => Promise<PermissionToolCallResult | undefined>) | undefined,
  getRules: () => readonly PermissionRule[],
  cwd: string,
  skipToolNames: ReadonlySet<string> = new Set(),
): (context: C, ...rest: any[]) => Promise<PermissionToolCallResult | undefined> {
  return async (context, ...rest) => {
    const prior = previous ? await previous(context, ...rest) : undefined;
    if (prior?.block) return prior;
    const name = context.toolCall?.name;
    if (typeof name !== "string" || skipToolNames.has(name)) return prior;
    const input = context.args && typeof context.args === "object" ? (context.args as Record<string, unknown>) : {};
    const denial = permissionDenial(name, input, getRules(), cwd);
    if (denial) return { block: true, reason: denial };
    return prior;
  };
}

/** 沙箱边界档位是否允许装配某个工具名的工具（不看 permission 规则）。 */
export function allowsToolUnderBoundary(name: string, boundary: ToolSurfaceBoundary): boolean {
  if (SHELL_TOOL_NAMES.includes(name) && boundary.bash === "deny") return false;
  if (WRITE_TOOL_NAMES.includes(name) && !boundary.writable) return false;
  return true;
}

export interface ToolSurfaceInput<T extends { name: string }> {
  boundary: ToolSurfaceBoundary;
  /** 装配期准备好的工具（受管调用是沙箱版 read/bash/edit/write）。 */
  tools: readonly T[];
  /** 联网档位为 public-http 时才追加的联网取数工具（受管调用里来自宿主基础工具表）。 */
  webTools?: readonly T[];
  /** 给了就只保留其中的名字（调用点自带基础工具表时，模型只看得到它有的那些）。 */
  grantedNames?: ReadonlySet<string>;
  /** 明确排除的名字（excludeTools / 会话排除 / agentType 拒绝列表）。 */
  excluded?: ReadonlySet<string>;
  /** 调用点要求必须可用的工具名；任何一个不可用即边界不成立。 */
  required?: readonly string[];
  /** 边界约束前的全部候选，只用来报告「因边界而不可用」的名字。 */
  candidates?: readonly T[];
}

export interface ResolvedToolSurface<T> {
  tools: T[];
  /** 装配期没进工具面的候选名（因边界而削掉），只用于诊断。 */
  unavailableNames: string[];
}

export function resolveToolSurface<T extends { name: string }>(input: ToolSurfaceInput<T>): ResolvedToolSurface<T> {
  const keep = (tool: T) =>
    allowsToolUnderBoundary(tool.name, input.boundary) &&
    (!input.grantedNames || input.grantedNames.has(tool.name));
  // 联网工具只在公开联网档位下装配——联网档位的判定只在这里，不在调用方。
  const webTools = input.boundary.net === "public-http" ? (input.webTools ?? []) : [];
  const tools = [...input.tools.filter(keep), ...webTools.filter(keep)];
  const names = new Set(tools.map((tool) => tool.name));
  const missing = input.required?.filter((name) => input.excluded?.has(name) || !names.has(name));
  if (missing?.length) throw boundaryError(`required tools are not available under the call boundary: ${missing.join(", ")}`);
  const unavailableNames = [...new Set((input.candidates ?? []).filter((tool) => !names.has(tool.name)).map((tool) => tool.name))];
  return { tools, unavailableNames };
}

/** 派发时观测到的工具面：会话实际能用的命令名与由此得出的两个实施范围。 */
export function observeToolSurface(
  available: readonly string[],
  mode: ActiveToolSandboxMode | "off",
): AgentToolSurfaceObservation {
  const names = [...new Set(available)].sort();
  return {
    available: names,
    fileTools: names.some((name) => FILE_TOOL_NAMES.includes(name)) ? "path-checked" : "unavailable",
    shell: SHELL_TOOL_NAMES.some((name) => names.includes(name)) && mode === "container" ? "container-admitted" : "unavailable",
  };
}
