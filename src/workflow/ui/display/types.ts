/**
 * Workflow 展示层共享类型。
 *
 * 运行快照（`WorkflowSnapshot` / `WorkflowAgentSnapshot`）是执行器产出的数据，
 * 定义在 `infra/runtime/snapshot.ts`；这里只留展示契约与主题接口。
 */

import type { WorkflowSnapshot } from "../../infra/runtime/snapshot.js";

export interface WorkflowDisplay {
  update(snapshot: WorkflowSnapshot): void;
  complete(snapshot: WorkflowSnapshot): void;
  clear(): void;
}

export interface WorkflowDisplayOptions {
  key?: string;
  placement?: "aboveEditor" | "belowEditor";
  maxAgents?: number;
  showStatus?: boolean;
  showResultPreviews?: boolean;
}

/** 渲染在无真实 Theme 时也能工作的最小主题接口（工具输出、测试）。 */
export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}
