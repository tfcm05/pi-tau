/**
 * 交互式 `/workflows` 导航器：
 *
 *   runs ──enter──▶ phases ──enter──▶ agents ──enter──▶ agent 详情
 *        ◀──esc───        ◀──esc────         ◀──esc────
 *        ◀── (runs 视图中的已保存项) ──enter──▶ 保存详情
 *
 * 按键：↑/↓（或 j/k）选择 · enter/→ 进入 · esc/← 返回（顶层 esc 关闭）
 *       runs 上：p 暂停 · x 停止 · r 重启 · R 从失败步重跑 · s 保存 · q 退出
 *       已保存项上：x 删除 · q 退出
 *
 * 状态机与行渲染是纯函数且有单元测试；pi-tui 组件外壳
 * （openWorkflowNavigator）把它们接到实时的管理器事件上。
 */

export type {
  ItemIdentity,
  ItemKind,
  NavigatorInputMode,
  NavigatorSnapshot,
  VisibleNavigatorItem,
  VisibleRunItem,
  VisibleSavedItem,
  ViewKind,
} from "./types.js";
export { shortModel, NavigatorModel } from "./model.js";
export { safeInputText } from "./input.js";
export { NavigatorState } from "./state.js";
export { renderNavigator } from "./render.js";
export type { NavAction } from "./keys.js";
export { keyToAction } from "./keys.js";
export type { NavigatorOptions } from "./open.js";
export { openWorkflowNavigator } from "./open.js";
