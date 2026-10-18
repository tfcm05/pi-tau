/**
 * 待办面板：勾选 / 下一项 / 自动级联分发 / 导出。
 * 勾选与下一项永不 materialize / start。
 * 自动级联分发开（须确认）= 回传推进 + Tasks sync 自动再批；仍 ≠ HEADLESS（无 UI 还须 env）。
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  advanceCurrent,
  formatTodosChecklistFromState,
  formatTodosExport,
  loadTodosWithMeta,
  setTodoDone,
  setYolo,
  TodosStoreError,
} from "./store.js";
import {
  YOLO_ENABLE_CONFIRM_BODY,
  YOLO_ENABLE_CONFIRM_TITLE,
  YOLO_LEGACY_CLEARED_NOTIFY,
  type PlanTodoState,
} from "./types.js";

const ACT_TOGGLE = "勾选/取消当前项";
const ACT_NEXT = "下一项";
const ACT_YOLO = "切换自动级联分发（回传后自动推进并再分发；危险）";
const ACT_EXPORT = "导出只读摘要";
const ACT_DONE = "完成核对";
const ACT_YOLO_CONFIRM = "确认开启（跳过批准框并自动分发）";
const ACT_YOLO_CANCEL = "取消";

export interface TodosPanelResult {
  state: PlanTodoState | null;
  /** 面板是否正常关闭（完成核对或取消）。 */
  closed: boolean;
  error?: string;
}

type PanelUI = Pick<ExtensionUIContext, "select" | "notify"> & {
  confirm?: ExtensionUIContext["confirm"];
};

export async function confirmEnableYolo(ui: PanelUI): Promise<boolean> {
  if (typeof ui.confirm === "function") {
    return Boolean(await ui.confirm(YOLO_ENABLE_CONFIRM_TITLE, YOLO_ENABLE_CONFIRM_BODY));
  }
  // 无 confirm 时用 select 二次确认（文案仍含必含短语）
  const choice = await ui.select(`${YOLO_ENABLE_CONFIRM_TITLE}\n${YOLO_ENABLE_CONFIRM_BODY}`, [
    ACT_YOLO_CONFIRM,
    ACT_YOLO_CANCEL,
  ]);
  return choice === ACT_YOLO_CONFIRM;
}

/**
 * 交互待办面板。损坏 store → fail-closed 拒载 + notify，不静默重建。
 */
export async function showTodosPanel(
  ui: PanelUI,
  cwd: string,
  planId: string,
  hasUI: boolean,
): Promise<TodosPanelResult> {
  let state: PlanTodoState;
  try {
    const meta = loadTodosWithMeta(cwd, planId);
    state = meta.state;
    if (meta.clearedLegacyYolo) {
      ui.notify(YOLO_LEGACY_CLEARED_NOTIFY, "warning");
    }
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
    const yoloLabel = state.yolo ? "自动级联分发：开" : "自动级联分发：关";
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
        if (state.yolo) {
          state = setYolo(cwd, planId, false);
          ui.notify("已关自动级联分发。", "info");
        } else {
          const ok = await confirmEnableYolo(ui);
          if (!ok) {
            ui.notify("已取消，自动级联分发仍关。", "info");
          } else {
            state = setYolo(cwd, planId, true);
            ui.notify(
              "已开自动级联分发：回传后推进当前项；有新 Tasks 将自动批准分发（仍 ≠ 无头 env）。",
              "warning",
            );
          }
        }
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
