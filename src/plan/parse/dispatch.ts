/** 计划分发参数：Script 行解析与 workflow args 组装。 */

import type { PlannedDispatchTask } from "./parse.js";

/**
 * 解析 Script: 行——`name` 后可跟一个 JSON args 对象：
 * `Script: deep-research {"question":"..."}`。JSON 无效则回退为无参数（用默认值）。
 */
export function parseScriptLine(scriptLine: string): { name: string; args?: Record<string, unknown> } {
  const name = scriptLine.trim().split(/\s+/)[0] || "plan";
  const rest = scriptLine.trim().slice(name.length).trim();
  if (!rest) return { name };
  try {
    return { name, args: JSON.parse(rest) as Record<string, unknown> };
  } catch {
    return { name }; // JSON 无效 -> 采用该名称的默认值
  }
}

/**
 * Script: 行未带参数时，按脚本名提供默认分发参数：
 * deep-research 取 `{ question }`（取第一条任务，否则用计划上下文），
 * 其余脚本一律取 `{ tasks, context }`。
 * 显式 JSON 覆盖同名键，不换掉默认值——`Script: plan {"foo":1}` 仍带上 tasks。
 */
export function buildDispatchArgs(
  name: string,
  explicit: Record<string, unknown> | undefined,
  tasks: PlannedDispatchTask[],
  context: string | undefined,
): Record<string, unknown> {
  const defaults =
    name === "deep-research"
      ? { question: tasks[0]?.description ?? context ?? "" }
      : { tasks, context };
  if (!explicit) return defaults;
  return { ...defaults, ...explicit };
}
