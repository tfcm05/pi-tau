/**
 * 待办面板：勾选 / 下一项 / yolo / 导出。
 * MF2：永不 materialize / start / 批准；yolo ≠ HEADLESS。
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  advanceCurrent,
  formatTodosChecklistFromState,
  formatTodosExport,
  loadTodos,
  setTodoDone,
  setYolo,
  TodosStoreError,
} from "./store.js";
import type { PlanTodoState } from "./types.js";

const ACT_TOGGLE = "勾选/取消当前项";
const ACT_NEXT = "下一项";
const ACT_YOLO = "切换 yolo（仅推进当前，不分发）";
const ACT_EXPORT = "导出只读摘要";
const ACT_DONE = "完成核对";

export interface TodosPanelResult {
  state: PlanTodoState | null;
  /** 面板是否正常关闭（完成核对或取消）。 */
  closed: boolean;
  error?: string;
}

/**
 * 交互待办面板。损坏 store → fail-closed 拒载 + notify，不静默重建。
 */
export async function showTodosPanel(
  ui: Pick<ExtensionUIContext, "select" | "notify">,
  cwd: string,
  planId: string,
  hasUI: boolean,
): Promise<TodosPanelResult> {
  let state: PlanTodoState;
  try {
    state = loadTodos(cwd, planId);
  } catch (error) {
    const msg =
      error instanceof TodosStoreError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    ui.notify(`待办拒载：${msg}。请修复该文件，或删后由下次 Tasks sync 重建。`, "error");
    return { state: null, closed: true, error: msg };
  }

  if (!hasUI) {
    ui.notify(formatTodosChecklistFromState(state), "info");
    return { state, closed: true };
  }

  for (;;) {
    const yoloLabel = state.yolo ? "yolo：开" : "yolo：关";
    const cur =
      state.currentIndex >= 0 && state.currentIndex < state.items.length
        ? state.items[state.currentIndex]
        : undefined;
    const header = [
      `待办 ${planId} · revAtSync ${state.revAtSync} · ${yoloLabel}`,
      cur ? `当前：${cur.done ? "✓" : "○"} ${cur.text}` : "当前：无",
      "",
      formatTodosChecklistFromState(state),
    ].join("\n");

    const choice = await ui.select(header, [ACT_TOGGLE, ACT_NEXT, ACT_YOLO, ACT_EXPORT, ACT_DONE]);
    if (choice === undefined || choice === ACT_DONE) {
      return { state, closed: true };
    }
    try {
      if (choice === ACT_TOGGLE) {
        if (cur) state = setTodoDone(cwd, planId, cur.id, !cur.done);
      } else if (choice === ACT_NEXT) {
        state = advanceCurrent(cwd, planId);
      } else if (choice === ACT_YOLO) {
        state = setYolo(cwd, planId, !state.yolo);
        ui.notify(
          state.yolo
            ? "已开 yolo：仅在级联回传后推进当前项；仍弹批准，绝不自动分发。"
            : "已关 yolo。",
          "info",
        );
      } else if (choice === ACT_EXPORT) {
        ui.notify(formatTodosExport(state), "info");
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ui.notify(`待办写入失败：${msg}`, "error");
      return { state, closed: true, error: msg };
    }
  }
}
