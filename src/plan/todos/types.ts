/** 规划待办运行态（与契约 plan.md / workflow.js 解耦）。 */

export interface PlanTodoItem {
  id: string;
  text: string;
  done: boolean;
  fileRef?: string;
  /** 对齐 Tasks：优先匹配此键，回落 text。 */
  taskKey?: string;
}

export interface PlanTodoState {
  v: 1;
  planId: string;
  revAtSync: number;
  items: PlanTodoItem[];
  /** -1 = 无当前项。 */
  currentIndex: number;
  updatedAt: string;
  /** 默认 false；COMPLETE/exit 强制 false。永不触发分发。 */
  yolo?: boolean;
}
