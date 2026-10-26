/** 规划待办运行态：store / 面板；勾选与下一项禁止分发 API。 */

export type { PlanTodoItem, PlanTodoState } from "./types.js";
export type { LoadTodosMeta } from "./store.js";
export {
  PLAN_TODO_STATE_V,
  CASCADE_ENABLE_CONFIRM_BODY,
  CASCADE_ENABLE_CONFIRM_TITLE,
  DISPATCH_PERM_ENABLE_CONFIRM_BODY,
  DISPATCH_PERM_ENABLE_CONFIRM_PHRASE,
  DISPATCH_PERM_ENABLE_CONFIRM_TITLE,
  DISPATCH_PERM_HEADLESS_FLAG,
  GATES_LEGACY_CLEARED_NOTIFY,
  GATES_V2_MIGRATED_NOTIFY,
} from "./types.js";
export {
  TodosStoreError,
  advanceCurrent,
  clearGates,
  formatGateLines,
  formatTodosChecklistFromState,
  formatTodosExport,
  loadTodos,
  loadTodosWithMeta,
  saveTodos,
  beginTodosTurnCache,
  endTodosTurnCache,
  withTodosTurnCache,
  withTodosTurnCacheAsync,
  __todosDiskReadCount,
  setCascade,
  setDispatchPerm,
  setGates,
  setTodoDone,
  syncTodosFromTasks,
  todosRelativePath,
} from "./store.js";
export {
  showTodosPanel,
  confirmEnableCascade,
  confirmEnableDispatchPerm,
  type TodosPanelResult,
} from "./panel.js";
