/** 规划待办运行态（与契约 plan.md / workflow.js 解耦）。 */

export interface PlanTodoItem {
  id: string;
  text: string;
  done: boolean;
  fileRef?: string;
  /** 对齐 Tasks：优先匹配此键，回落 text。 */
  taskKey?: string;
}

/**
 * v1：旧「仅推进 current、不自动批」语义（产品曾称 YOLO）。
 * v2：自动级联分发（回传推进 + Tasks sync 自动再批；须确认开启）。
 * 加载 v1 时若 yolo:true → 强制 false 并升 v2（R-MF1）。
 */
export interface PlanTodoState {
  v: 1 | 2;
  planId: string;
  revAtSync: number;
  items: PlanTodoItem[];
  /** -1 = 无当前项。 */
  currentIndex: number;
  updatedAt: string;
  /**
   * 产品名：自动级联分发。磁盘字段名仍为 yolo（便宜兼容；UI/斜杠勿再展示 YOLO）。
   * 默认 false；COMPLETE/exit 强制 false。
   * v2 语义：开 = 回传推进 + 有 UI（或 HEADLESS env）时自动批准分发。
   * 勾选 / 下一项永不 materialize。
   */
  yolo?: boolean;
}

export const PLAN_TODO_STATE_V = 2 as const;

export const YOLO_LEGACY_CLEARED_NOTIFY =
  "自动级联分发（原 YOLO）已升级为含自动批准，已关闭；若需要请用 /plan auto-cascade 重新打开（须确认）";

export const YOLO_ENABLE_CONFIRM_TITLE = "开启自动级联分发";

/** 二次确认文案必须含此句（R-MF2 / 测例可断言）。 */
export const YOLO_ENABLE_CONFIRM_PHRASE =
  "将跳过批准框，在后续 Tasks sync 时自动 materialize 并 start";

export const YOLO_ENABLE_CONFIRM_BODY = `${YOLO_ENABLE_CONFIRM_PHRASE}。危险；可随时用面板或 /plan auto-cascade off 关闭。`;

export const YOLO_HEADLESS_FLAG = "--i-understand-auto-dispatch";
