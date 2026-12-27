/**
 * 后台运行结果文本：摘要、token 短格式与完整结果路径。
 * 会话绑定 / 重试 ACK 仍见 `./session.ts` / `./core.ts`。
 */

import { join } from "node:path";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowSettings } from "../../infra/persistence/settings.js";
import { sanitizeRenderText } from "../../infra/runtime/sanitize.js";
import { fmtCost, fmtTokenSegment, fmtTokensShort, tokenFigures } from "../display/index.js";
import type { DeliveryFigures } from "./outcome.js";

export const DEFAULT_DELIVERED_MAX_CHARS = 400;


/**
 * 从 workflow 结果里挑出**模型该读的那段**。
 *
 * 优先字符串字段（`verdict`/`report`/`summary`/`synthesis`/`result`），其次纯字符串。
 * 对象转储只给**键名索引**而不是截断的 JSON：`maxChars` 砍在 JSON 中间时，模型看到的是
 * 半条记录——既不知道哪步失败，也读不到结论。脚本作者想传结论就该 return 一个字符串。
 */
export function summarizeResult(result: unknown, maxChars: number = DEFAULT_DELIVERED_MAX_CHARS): string {
  const finalize = (text: string): string => {
    const kept = text.length <= maxChars ? text : `${text.slice(0, maxChars)}…(已截断)`;
    return sanitizeRenderText(kept);
  };
  if (typeof result === "string") return finalize(result);
  if (result == null) return "(无返回值)";
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    for (const key of ["verdict", "report", "summary", "synthesis", "result"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) return finalize(val);
    }
    const keys = Object.keys(obj);
    if (keys.length === 0) return "(空对象)";
    return `(返回对象，未取到结论字段：${keys.slice(0, 12).join(", ")}${keys.length > 12 ? "…" : ""}；完整内容见下方路径)`;
  }
  return finalize(String(result));
}

/**
 * 后台结果通知的正文：终态抬头、逐项 agent、以及「模型该拿什么去规划」。
 *
 * 抬头必须反映真实终态——失败的运行报成「已完成」会让规划循环以为可以收尾。
 * 正文不倾倒 JSON：被 `maxChars` 从中间截断的 JSON 既读不出哪一步失败，也白占上下文。
 * 完整结果仍在 `resultPath`。
 */
export function deliverText(
  figures: DeliveryFigures,
  opts: { resultPath?: string; maxChars?: number } = {},
): string {
  const { name, status, agents, result, displayTokenUsage: tu, agentCount, durationMs } = figures;
  const cost = tu?.cost ? ` · ${fmtCost(tu.cost)}` : "";
  const segment = fmtTokenSegment(tokenFigures(tu), fmtTokensShort);
  const tokens = `${segment ? ` · ${segment}` : ""}${cost}`;
  const duration = durationMs ? ` · ${(durationMs / 1000).toFixed(1)}s` : "";
  const badge = status === "completed" ? "✓" : status === "failed" ? "✗" : "⊘";
  const verdict = status === "completed" ? "已完成" : status === "failed" ? "失败" : "已终止";

  const lines = [
    `${badge} 后台工作流 "${name}" ${verdict}（${agentCount} 个 agent${tokens}${duration}）。`,
  ];

  // 逐项：失败与跳过是规划循环唯一需要的信号。
  const rows = agents.filter((a) => a.status !== "done");
  if (rows.length > 0) {
    lines.push("", "未完成：");
    for (const a of rows) {
      const mark = a.status === "error" || a.status === "failed" ? "✗" : a.status === "skipped" ? "⊘" : "◆";
      const why = a.error ? ` — ${a.error.split("\n")[0]}` : "";
      lines.push(`  ${mark} ${a.label}（${a.status}）${why}`);
    }
  }

  lines.push("", summarizeResult(result, opts.maxChars));
  if (opts.resultPath) lines.push("", `↳ 完整结果：${opts.resultPath}`);
  return lines.join("\n");
}

/** 运行持久化结果 JSON 的绝对路径。持久化层无法解析时为 undefined——
 *  投递绝不能在 complete 处理器中抛异常。传入 result 且持久化层支持
 *  导出时，返回内容寻址的不可变产物——投递标记的后续更新不再重写它。 */
export function persistedResultPath(manager: WorkflowManager, runId: string, result?: unknown): string | undefined {
  try {
    const persistence = manager.getPersistence();
    if (result !== undefined && persistence.exportResult) return persistence.exportResult(runId, result);
    return join(persistence.getRunsDir(), `${runId}.json`);
  } catch {
    return undefined;
  }
}

/** 从设置读取的交付 JSON 转储截断上限，
 *  未设置或读取失败时默认 400。 */
export function deliveredMaxChars(opts: { loadSettings?: () => WorkflowSettings }): number {
  try {
    return opts.loadSettings?.().deliveredResultMaxChars ?? DEFAULT_DELIVERED_MAX_CHARS;
  } catch {
    return DEFAULT_DELIVERED_MAX_CHARS;
  }
}

