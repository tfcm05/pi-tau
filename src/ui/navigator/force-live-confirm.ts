/**
 * 导航器 forceLive 确认流：timeline `r` 与失败一键 `R` 共用。
 * 无 ui.confirm → fail-closed（不调 resume）。成功后由调用方打开 w（#27）。
 */

import {
  FORCE_LIVE_CHECKPOINT_REREQ_WARNING,
  FORCE_LIVE_NESTED_WARNING,
  FORCE_LIVE_PARALLEL_WARNING,
} from "../../workflow/force-live.js";

export type ForceLiveConfirmUi = {
  confirm?: (title: string, message: string) => boolean | Promise<boolean>;
  notify: (message: string, level?: "info" | "warning" | "error") => void;
};

export type ForceLiveResumeFn = (
  runId: string,
  opts: {
    forceLiveFrom: { callId: string };
    confirm?: (message: string) => Promise<boolean>;
  },
) => Promise<boolean>;

export type ConfirmAndForceLiveArgs = {
  runId: string;
  callId: string;
  /** 确认卡标题：失败一键「从失败步重跑」；时间轴「从指定点重跑」 */
  title: string;
  cost?: number;
  /** 可选失败摘要行 */
  failSummary?: string;
  errorAgentCount?: number;
};

export type ConfirmAndForceLiveResult =
  | { ok: true }
  | { ok: false; reason: "no-confirm" | "cancelled" | "rejected" | "error"; message?: string };

/** 构建确认卡正文（共享）。 */
export function buildForceLiveConfirmBody(args: ConfirmAndForceLiveArgs): string {
  const lines: string[] = [];
  if (args.failSummary) lines.push(args.failSummary);
  lines.push(`从 ${args.callId} 起强制重新执行（前缀可重放；非 Pi ctx.fork）。`);
  lines.push(`runId=${args.runId}`);
  if (args.cost !== undefined) {
    lines.push(`已花费 cost≈${args.cost}；后缀将重新计费。`);
  } else {
    lines.push("后缀将重新计费。");
  }
  if (args.errorAgentCount != null && args.errorAgentCount > 1) {
    lines.push(
      `另有 ${args.errorAgentCount - 1} 个失败 agent；若要另选失败步，请打开时间轴按 r。`,
    );
  }
  lines.push(FORCE_LIVE_NESTED_WARNING);
  lines.push(FORCE_LIVE_CHECKPOINT_REREQ_WARNING);
  lines.push(FORCE_LIVE_PARALLEL_WARNING);
  lines.push("若该步有 hostGate，将再次执行；worktree 将新建（旧树残留可在导航器按 w 清理）。");
  return lines.join("\n");
}

/**
 * 确认 + resume(forceLiveFrom)。
 * 无 confirm → 不调 resume（fail-closed）。
 */
export async function confirmAndForceLiveFrom(
  ui: ForceLiveConfirmUi,
  resume: ForceLiveResumeFn,
  args: ConfirmAndForceLiveArgs,
): Promise<ConfirmAndForceLiveResult> {
  if (typeof ui.confirm !== "function") {
    ui.notify("无法确认重跑（宿主未提供确认框）；已取消", "warning");
    return { ok: false, reason: "no-confirm" };
  }
  const body = buildForceLiveConfirmBody(args);
  const ok = Boolean(await ui.confirm(args.title, body));
  if (!ok) {
    ui.notify("已取消重跑", "info");
    return { ok: false, reason: "cancelled" };
  }
  const uiConfirm = async (message: string) => Boolean(await ui.confirm!(args.title, message));
  try {
    const resumed = await resume(args.runId, {
      forceLiveFrom: { callId: args.callId },
      confirm: uiConfirm,
    });
    if (!resumed) {
      ui.notify(`无法重跑 ${args.runId}`, "warning");
      return { ok: false, reason: "rejected" };
    }
    ui.notify(`已从 ${args.callId} 重跑 · ${args.runId}`, "info");
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ui.notify(`重跑失败：${message}`, "error");
    return { ok: false, reason: "error", message };
  }
}
