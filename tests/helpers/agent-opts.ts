/**
 * 假 agent 的入参形状助手。
 *
 * 为什么需要它：`WorkflowAgentRunner.run(prompt, options?)` 的 `options` 是
 * 真实的 `AgentRunOptions`——里面 `systemTools` 是 `ToolDefinition[]`，其
 * `execute` 的真实签名是五个参数 `(toolCallId, params, signal, onUpdate, ctx)`。
 * 测试里手写一个更窄的本地类型（`{ systemTools?: { name, execute(id, p) }[] }`）
 * 看着更省事，但它与接口不兼容，`tsc` 会直接报错；而一旦写成 `options?: never`
 * 之类的宽泛签名，`opts.systemTools` 又会退化成 unknown。
 *
 * 所以：假 agent 的参数一律声明成真实的 `AgentRunOptions`，需要探针式调用
 * （只按名字取工具、只传前两个参数）时经这里转换——转换点集中一处，改签名
 * 时编译器只需要在一个地方提醒你。
 */
import type { TSchema } from "typebox";
import type { AgentRunOptions } from "../../src/workflow/agents/agent/index.js";

/**
 * 假 agent 第二参数的确切类型。
 *
 * `AgentRunOptions` 带默认参数（`= undefined`），而 `WorkflowAgentRunner.run`
 * 声明的是 `AgentRunOptions<TSchema>`（typebox 的基类型）。裸写
 * `AgentRunOptions` 会实例化成 `AgentRunOptions<undefined>`，两者不等价，
 * 假 agent 仍然“不兼容”。这里固定成接口真正要的那个实例，让每个假 agent
 * 一次写对。
 */
export type AgentRunOptionsLike = AgentRunOptions<TSchema>;

/** systemTools 的探针面：测试只按名字找工具，并只传 toolCallId + params。 */
export interface ProbeTool {
  name: string;
  execute: (toolCallId: string, params: unknown) => Promise<unknown>;
}

/** 把 `AgentRunOptions.systemTools` 降到探针面（测试专用的有意收窄）。 */
export function probeTools(opts?: AgentRunOptionsLike): ProbeTool[] | undefined {
  return opts?.systemTools as unknown as ProbeTool[] | undefined;
}

/** 按名字取一个 systemTools 探针。 */
export function probeTool(opts: AgentRunOptionsLike | undefined, name: string): ProbeTool | undefined {
  return probeTools(opts)?.find((tool) => tool.name === name);
}
