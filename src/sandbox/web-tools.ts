/**
 * 联网工具的归属标记（底层）：一个工具对象是不是「联网工具」。
 *
 * 规则组边界里的 `net` 档位决定一次派发给不给联网工具；
 * 通用 agent runner 只该知道「这个工具是联网工具」，不必知道它由哪个内置工作流
 * 模式创建、用什么解析网页。所以标记放在这一层：创建者打标，装配期读取。
 *
 * 用对象身份（WeakSet）而不是名字判定：宿主扩展可能注册同名工具，名字不能证明
 * 它就是我们造的那个能出网的实现。
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const webTools = new WeakSet<ToolDefinition>();

/** 创建联网工具的一方调它打标。 */
export function markWebTool(tool: ToolDefinition): ToolDefinition {
  webTools.add(tool);
  return tool;
}

export function isWebTool(tool: ToolDefinition): boolean {
  return webTools.has(tool);
}
