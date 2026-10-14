/**
 * plan 模式的展示面板：方案选择（[PLAN CHOOSE]）与澄清提问（[PLAN ASK]）
 * 的 UI 收集。解析（extractPlanInteraction）留在同目录 parse.ts，
 * 展示收口在本模块——交互请求的数据形态与弹窗行为集中于此，无 UI 环境
 * 统一降级为 undefined（调用方回传提示并要求模型继续规划）。
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** 规划者的用户交互请求数据形态。 */
export interface PlanInteraction {
  type: "ask" | "choose";
  /** 面板标题 / 提问内容。 */
  question: string;
  /** 可选方案（choose 时）——已去掉编号前缀，可含推荐标注。 */
  options?: string[];
}

/**
 * 选择面板末尾的兜底项：所有方案都不合适时选它，进入「拒绝并说明」流程——
 * 方案不被强制二选一，用户总能拒绝并表达自己的期望。
 */
export const PLAN_REJECT_OPTION = "以上都不合适（拒绝并说明）";

/**
 * 弹出交互面板收集用户输入：
 * - choose：选择面板（末尾附 PLAN_REJECT_OPTION 兜底项）——选中某个方案后
 *   追加「补充说明」输入行（可跳过），选兜底项则改为「拒绝并说明」多行输入。
 * - ask：多行输入框（`editor`），用户自由补充说明。
 *
 * 返回结构化回答，形如：
 *   `选择「方案一（推荐）：…」` / `选择「…」\n补充说明：…`
 *   `拒绝所有方案：\n…`
 * 用户取消（Esc）或当前环境无交互 UI（hasUI=false）时返回 undefined——
 * 由调用方决定如何回传给模型继续规划。
 */
export async function showPlanInteraction(
  ui: Pick<ExtensionUIContext, "select" | "editor" | "input">,
  interaction: PlanInteraction,
  hasUI: boolean,
): Promise<string | undefined> {
  if (!hasUI) return undefined;
  if (interaction.type === "ask") {
    return await ui.editor(interaction.question, "");
  }
  // choose：选择面板 + 拒绝兜底项，选中后补充说明，拒绝则说明原因。
  const picked = await ui.select(interaction.question, [...(interaction.options ?? []), PLAN_REJECT_OPTION]);
  if (picked === undefined) return undefined; // 用户取消（Esc）
  if (picked === PLAN_REJECT_OPTION) {
    const reason = await ui.editor("这些方案都不合适——请说明原因或期望的做法：", "");
    return reason?.trim() ? `拒绝所有方案：\n${reason.trim()}` : "拒绝所有方案（未说明原因）。";
  }
  const note = await ui.input("补充说明（可选，直接回车跳过）", "");
  return note?.trim() ? `选择「${picked}」\n补充说明：${note.trim()}` : `选择「${picked}」`;
}