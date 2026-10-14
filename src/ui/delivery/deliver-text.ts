/**
 * 后台运行结果文本：摘要、token 短格式与完整结果路径。
 * 会话绑定 / 重试 ACK 仍见 `./session.ts` / `./core.ts`。
 */

import { join } from "node:path";
import type { ManagedRun, WorkflowManager } from "../../manager/index.js";
import type { WorkflowSettings } from "../../infra/persistence/settings.js";
import { sanitizeRenderText } from "../../infra/runtime/sanitize.js";
import { fmtCost, fmtTokenSegment, tokenFigures } from "../display/index.js";
import { runOutcome } from "./outcome.js";

export const DEFAULT_DELIVERED_MAX_CHARS = 400;


/**
 * 从 workflow 结果中挑选整洁易读的摘要，按偏好顺序：
 * `verdict`/`report`/`summary`/`synthesis` 字符串字段、纯字符串结果，
 * 否则为截断至 `maxChars` 的 JSON 转储。转储被截断时报告丢弃的大小
 * （完整结果仍可经 {@link deliverText} 追加的指针访问）。
 */
export function summarizeResult(result: unknown, maxChars: number = DEFAULT_DELIVERED_MAX_CHARS): string {
  // 投递内容会作为用户消息注入会话并渲染到终端（display: true），
  // 因此字符结果必须净化（ANSI/控制符剥离）并截断：workflow 结果
  // 可能携带来自 web 抓取等不可信源的原始文本，原样透传会造成
  // 终端注入与对主模型的提示注入。完整结果仍可经 resultPath 访问。
  const finalize = (text: string): string => {
    const kept =
      text.length <= maxChars ? text : `${text.slice(0, maxChars)}…(已截断)`;
    return sanitizeRenderText(kept);
  };
  if (typeof result === "string") return finalize(result);
  if (result == null) return "null";
  if (typeof result === "object") {
    const obj = result as Record<string, unknown>;
    // `synthesis` 是合成风格工作流的常见结果键。
    for (const key of ["verdict", "report", "summary", "synthesis"] as const) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) return finalize(val);
    }
  }
  return finalize(JSON.stringify(result, null, 2));
}



/** 空间受限摘要的紧凑 token 计数：980、12.4K、1.3M。 */
export function fmtTokensShort(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
export function deliverText(run: ManagedRun, opts: { resultPath?: string; maxChars?: number } = {}): string {
  // 口径统一在 runOutcome 里：这里要的是“展示那份”，token 数绝不拿快照累计冒充。
  const outcome = runOutcome(run);
  const summary = summarizeResult(outcome.result, opts.maxChars);
  const tu = outcome.displayTokenUsage;
  const cost = tu?.cost ? ` · ${fmtCost(tu.cost)}` : "";
  const segment = fmtTokenSegment(tokenFigures(tu), fmtTokensShort);
  const tokens = `${segment ? ` · ${segment}` : ""}${cost}`;
  const agents = outcome.agentCount;
  const duration = outcome.durationMs ? ` · ${(outcome.durationMs / 1000).toFixed(1)}s` : "";
  const lines = [
    `✓ 后台工作流 "${run.snapshot.name}" 已完成（${agents} 个 agent${tokens}${duration}）。`,
    "",
    summary,
  ];
  // 始终指向完整持久化结果，保证截断部分不丢失——即使上面的摘要
  // 已是完整的 verdict/summary 字段或未截断的转储。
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

