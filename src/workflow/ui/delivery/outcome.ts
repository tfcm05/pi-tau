/**
 * 交付口径的“一次运行的结果”。
 *
 * `run.result` 与 `run.snapshot` 各存了一份计数，而两者的可用时机不同：result 只在
 * 跑完时才有，snapshot 一路随进度更新。之前 `core.ts` 与 `deliver-text.ts` 各自
 * 现写 `run.result?.X ?? run.snapshot.X`，同一条“该信谁”的规则被两处搬运，改一处
 * 就漂移。这里把它收成一处的两个**具名**字段——注意不是统一成一条回退链：
 * 展示用的 token 数**故意不回退**快照（快照是截至某一刻的累计，拿它冒充最终用量
 * 会虚报），持久化那份才允许退，因为空着比退一步更糟。时长同理不回退（见 durationMs）。
 */

import type { ManagedRun } from "../../manager/types.js";
import type { WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import type { WorkflowRunResult } from "../../types.js";

export interface RunOutcome {
  /** 工作流返回值（`return` 的那份）。 */
  result: unknown;
  /**
   * 展示用的 token 用量：只认 result 那份。没跑完就没有最终用量，
   * 宁可不报，也不拿快照的中间累计冒充。
   */
  displayTokenUsage: WorkflowRunTokenUsage;
  /** 持久化用的 token 用量：result 优先，缺了退回快照累计。 */
  recordedTokenUsage: WorkflowSnapshot["tokenUsage"];
  /** agent 数：result 优先，缺了退回快照（快照随进度更新，同一条持久化理由）。 */
  agentCount: number;
  /** 时长：只有 result 那份，**不回退** snapshot.durationMs。 */
  durationMs: number | undefined;
}

/** 投递正文能接受的用量形状：result 那份可能没有 cost，持久化那份一定有。 */
export type DeliveryTokenUsage =
  | RunOutcome["displayTokenUsage"]
  | NonNullable<RunOutcome["recordedTokenUsage"]>;

/** 投递正文需要的东西：名字、终态、逐项 agent 与展示用的那几个数。 */
export type DeliveryFigures = {
  name: string;
  /** 终态。它决定抬头是 ✓ 还是 ✗ —— 失败的运行不能报成「已完成」。 */
  status: "completed" | "failed" | "aborted";
  /** 逐项 agent 结果：规划循环要靠它知道**哪一步**失败了，而不是整份 JSON 的中间部分。 */
  agents: ReadonlyArray<{ label: string; status: string; error?: string }>;
  result: RunOutcome["result"];
  displayTokenUsage: DeliveryTokenUsage;
  agentCount: RunOutcome["agentCount"];
  durationMs: RunOutcome["durationMs"];
};

/** result 那份的用量的类型；键存在与否本身就是“跑完了没有”的信号。 */
type WorkflowRunTokenUsage = WorkflowRunResult["tokenUsage"];

/** 终态。`run.result` 在跑完时才有，否则看快照与 run 状态。 */
export function runTerminalStatus(
  run: Pick<ManagedRun, "status" | "result">,
): DeliveryFigures["status"] {
  if (run.status === "failed" || run.status === "aborted") return run.status;
  return "completed";
}

/** 从一次运行读出交付要用到的那几个数。 */
export function runOutcome(run: Pick<ManagedRun, "result" | "snapshot">): RunOutcome {
  return {
    result: run.result?.result,
    displayTokenUsage: run.result?.tokenUsage,
    recordedTokenUsage: run.result?.tokenUsage ?? run.snapshot.tokenUsage,
    agentCount: run.result?.agentCount ?? run.snapshot.agentCount,
    durationMs: run.result?.durationMs,
  };
}
