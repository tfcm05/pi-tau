/**
 * 待办面板：勾选 / 下一项 / 导出。两闸只读展示；开启仅批准框或 slash。
 * 勾选与下一项永不 materialize / start。
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  advanceCurrent,
  formatGateLines,
  formatTodosChecklistFromState,
  formatTodosExport,
  loadTodosWithMeta,
  setTodoDone,
  TodosStoreError,
} from "./store.js";
import {
  AUTO_CASCADE_ENABLE_CONFIRM_BODY,
  AUTO_CASCADE_ENABLE_CONFIRM_TITLE,
  CASCADE_ENABLE_CONFIRM_BODY,
  CASCADE_ENABLE_CONFIRM_TITLE,
  DISPATCH_PERM_ENABLE_CONFIRM_BODY,
  DISPATCH_PERM_ENABLE_CONFIRM_TITLE,
  YOLO_LEGACY_CLEARED_NOTIFY,
  YOLO_V2_MIGRATED_NOTIFY,
  type PlanTodoState,
} from "./types.js";

const ACT_TOGGLE = "勾选/取消当前项";
const ACT_NEXT = "下一项";
const ACT_EXPORT = "导出只读摘要";
const ACT_DONE = "完成核对";
const ACT_CONFIRM = "确认开启";
const ACT_CANCEL = "取消";

export interface TodosPanelResult {
  state: PlanTodoState | null;
  /** 面板是否正常关闭（完成核对或取消）。 */
  closed: boolean;
  error?: string;
}

type PanelUI = Pick<ExtensionUIContext, "select" | "notify"> & {
  confirm?: ExtensionUIContext["confirm"];
};

async function confirmWithFallback(
  ui: PanelUI,
  title: string,
  body: string,
): Promise<boolean> {
  if (typeof ui.confirm === "function") {
    return Boolean(await ui.confirm(title, body));
  }
  const choice = await ui.select(`${title}\n${body}`, [ACT_CONFIRM, ACT_CANCEL]);
  return choice === ACT_CONFIRM;
}

/** 弱确认：开级联（不含跳过批准框）。 */
export async function confirmEnableCascade(ui: PanelUI): Promise<boolean> {
  return confirmWithFallback(ui, CASCADE_ENABLE_CONFIRM_TITLE, CASCADE_ENABLE_CONFIRM_BODY);
}

/** 强确认：开分发权限。 */
export async function confirmEnableDispatchPerm(ui: PanelUI): Promise<boolean> {
  return confirmWithFallback(
    ui,
    DISPATCH_PERM_ENABLE_CONFIRM_TITLE,
    DISPATCH_PERM_ENABLE_CONFIRM_BODY,
  );
}

/** 强确认：联开两闸（旧 auto-cascade）。 */
export async function confirmEnableAutoCascade(ui: PanelUI): Promise<boolean> {
  return confirmWithFallback(
    ui,
    AUTO_CASCADE_ENABLE_CONFIRM_TITLE,
    AUTO_CASCADE_ENABLE_CONFIRM_BODY,
  );
}

/** @deprecated 用 confirmEnableAutoCascade */
export async function confirmEnableYolo(ui: PanelUI): Promise<boolean> {
  return confirmEnableAutoCascade(ui);
}

/**
 * 交互待办面板。损坏 store → fail-closed 拒载 + notify，不静默重建。
 * 两闸只读；禁止面板一键无确认开闸。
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
    } else if (meta.migratedYoloToGates) {
      ui.notify(YOLO_V2_MIGRATED_NOTIFY, "info");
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
    const gates = formatGateLines(state);
    const cur =
      state.currentIndex >= 0 && state.currentIndex < state.items.length
        ? state.items[state.currentIndex]
        : undefined;
    const header = [
      `待办 ${planId} · revAtSync ${state.revAtSync} · ${gates.cascade} · ${gates.dispatch}`,
      cur ? `当前：${cur.done ? "✓" : "○"} ${cur.text}` : "当前：无",
      "",
      formatTodosChecklistFromState(state),
    ].join("\n");

    const choice = await ui.select(header, [ACT_TOGGLE, ACT_NEXT, ACT_EXPORT, ACT_DONE]);
    if (choice === undefined || choice === ACT_DONE) {
      return { state, closed: true };
    }
    try {
      if (choice === ACT_TOGGLE) {
        if (cur) state = setTodoDone(cwd, planId, cur.id, !cur.done);
      } else if (choice === ACT_NEXT) {
        state = advanceCurrent(cwd, planId);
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
