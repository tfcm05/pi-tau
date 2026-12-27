import type { PersistedRunState, RunStatus } from "../../infra/persistence/run.js";
import type { ManagedRun } from "../../manager/types.js";

/** 只投影已有事实，不改磁盘状态，不代替管理器检查租约。 */
export interface RunView {
  status: string;
  pauseReason?: string;
  settlement?: "stopping" | "unverified";
  pendingCalls?: number;
}

export function runView(record?: PersistedRunState, live?: ManagedRun) {
  const status = live?.status ?? record?.status ?? "unknown";
  const pauseReason = live?.manualStop ? "manual_stop" : record?.pauseReason;
  const pendingCalls = (live?.settlementBlocked ?? record?.settlementBlocked)?.pendingCalls;
  // 磁盘只记录上次观察。没有本地租约时不能断言 Agent 仍活着，也不能据此永久禁用恢复。
  const settlement: RunView["settlement"] = live?.lease && (live.manualStop || live.settlementBlocked)
    ? "stopping" : pendingCalls ? "unverified" : undefined;
  return { status, pauseReason, pendingCalls, settlement };
}

const labels: Record<RunStatus, string> = {
  pending: "等待中", running: "运行中", completed: "已完成",
  detached: "已停止", failed: "已停止", aborted: "已停止",
};

export function runStatusLabel(row: RunView): string {
  if (row.settlement === "stopping") return "正在停止";
  if (row.settlement === "unverified") return "停止待核实";
  return typeof row.status === "string" && Object.hasOwn(labels, row.status) ? labels[row.status as RunStatus] : "状态未知";
}

export function waitReason(row: RunView): string {
  if (row.pendingCalls) return `${row.settlement === "unverified" ? "上次记录：" : ""}${row.pendingCalls} 个 Agent 尚未退出`;
  if (row.settlement === "stopping") return "等待执行结束";
  if (row.pauseReason === "manual_stop") return "手动停止";
  if (row.pauseReason === "usage_limit") return "等待配额";
  if (row.pauseReason === "recovery_confirmation") return "等待重跑确认";
  return "";
}

export function runDescription(row: RunView): string {
  const reason = waitReason(row);
  const status = runStatusLabel(row);
  if (reason) return status + "：" + reason;
  if (row.status === "failed") return status + "（执行失败）";
  if (row.status === "aborted") return status + "（执行中断）";
  return status;
}
