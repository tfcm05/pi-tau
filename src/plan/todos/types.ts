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
 * `v` 为磁盘世代字段（读写必须保留数字，供迁移识别）：
 * - 1：旧「仅推进当前项、不自动批」（产品曾称 YOLO）；加载时两闸强制 false。
 * - 2：单闸 `yolo`=自动级联分发；仅当曾打开自动分发 → 两闸均 true，并写成当前格式。
 * - 3（当前）：两闸 `cascade` + `dispatchPerm`；写路径停写 yolo。
 */
export interface PlanTodoState {
  v: 1 | 2 | 3;
  planId: string;
  revAtSync: number;
  items: PlanTodoItem[];
  /** -1 = 无当前项。 */
  currentIndex: number;
  updatedAt: string;
  /**
   * 级联：允许多轮回传→再规划；开启确认一次。
   * 默认 false；关时同一 save 强制 dispatchPerm=false；COMPLETE/exit 强制 false。
   */
  cascade?: boolean;
  /**
   * 分发权限：级联已开时 Tasks sync 可否静默再批。
   * 默认 false；孤立 true（无级联）读时 normalize 为 false。
   */
  dispatchPerm?: boolean;
  /**
   * 仅迁移读；写路径停写。旧世代磁盘可能仍带此字段。
   * @deprecated 用 cascade + dispatchPerm
   */
  yolo?: boolean;
}

export const PLAN_TODO_STATE_V = 3 as const;

/** 旧待办曾开自动分发：升级后两闸关闭的通知（不得继承为静默再批）。 */
export const YOLO_LEGACY_CLEARED_NOTIFY =
  "自动级联分发（原 YOLO）已升级为级联+分发权限，已关闭。若需要请用 /plan cascade 与 /plan dispatch-perm 分别重新打开（须确认）";

/** 单闸自动分发世代曾打开：升级后两闸均开的通知。 */
export const YOLO_V2_MIGRATED_NOTIFY =
  "已拆成级联+分发权限（均开，等同原自动级联）";

export const CASCADE_ENABLE_CONFIRM_TITLE = "开启级联";
/** 弱确认：不得含「跳过批准框」。 */
export const CASCADE_ENABLE_CONFIRM_BODY =
  "回传后继续规划，每轮仍确认分发，除非另开分发权限。可随时 /plan cascade off 关闭。";

export const DISPATCH_PERM_ENABLE_CONFIRM_TITLE = "允许自动分发";
/** 强确认必含短语（测例可断言）。 */
export const DISPATCH_PERM_ENABLE_CONFIRM_PHRASE =
  "将跳过批准框，在后续 Tasks sync 时自动 materialize 并 start";
export const DISPATCH_PERM_ENABLE_CONFIRM_BODY = `${DISPATCH_PERM_ENABLE_CONFIRM_PHRASE}。可随时 /plan dispatch-perm off 关闭。`;

/** @deprecated 旧联开两闸确认标题；产品面已删，仅兼容旧引用。 */
export const AUTO_CASCADE_ENABLE_CONFIRM_TITLE = "开启级联并允许自动分发";
/** @deprecated 旧联开两闸确认正文；产品面已删。 */
export const AUTO_CASCADE_ENABLE_CONFIRM_BODY = `${DISPATCH_PERM_ENABLE_CONFIRM_PHRASE}。请分别用 /plan cascade 与 /plan dispatch-perm。`;

/** @deprecated 旧名；等同 DISPATCH_PERM_ENABLE_CONFIRM_* */
export const YOLO_ENABLE_CONFIRM_TITLE = DISPATCH_PERM_ENABLE_CONFIRM_TITLE;
/** @deprecated */
export const YOLO_ENABLE_CONFIRM_PHRASE = DISPATCH_PERM_ENABLE_CONFIRM_PHRASE;
/** @deprecated */
export const YOLO_ENABLE_CONFIRM_BODY = DISPATCH_PERM_ENABLE_CONFIRM_BODY;

export const YOLO_HEADLESS_FLAG = "--i-understand-auto-dispatch";
