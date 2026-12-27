/**
 * Token / 费用格式化辅助。
 */

// tokenFigures / aggregateAgentUsage 是纯用量函数，住在 infra/runtime/agent-usage.ts
// （持久化层的运行摘要用它，infra 不能反向依赖 ui）；这里再导出以保持展示面单入口。
export { aggregateAgentUsage, tokenFigures } from "../../infra/runtime/agent-usage.js";

/**
 * 为展示面格式化 token 计数：单独显示 “12.4K tok”，存在缓存读时显示
 * “89K tok · 3.0M cached”。缓存段仅在 `cacheRead > 0` 时展示，因此
 * 不缓存读的提供商（或从不重读缓存的一轮代理）显示为朴素的 “tok”，
 * 而非孤立无上下文的 “fresh”。`fmt` 按展示面调整数字样式（面板用
 * 紧凑式，打印视图用完整式）。
 */
export function fmtTokenCount(fresh: number, cacheRead: number, fmt: (n: number) => string): string {
  const f = fmt(fresh) || "0";
  return cacheRead > 0 ? `${f} tok · ${fmt(cacheRead)} cached` : `${f} tok`;
}

/**
 * 类似 {@link fmtTokenCount}，但两项均为 0（尚无数据）时返回空串，使
 * 展示面省略该段而非渲染虚假的 “0 tok”——例如日志重放的 reattach 运行，或
 * 代理全部被跳过的运行。各展示面应统一使用它，而非各自实现零值保护。
 * 当 `figures.estimated` 置位时，整段前缀 "~"——启发式得出的
 * 合计绝不以计量事实呈现。标记覆盖整段（新增+缓存），即使只有一个分量
 * 是启发式的——保守优先。
 */
export function fmtTokenSegment(
  figures: { fresh: number; cacheRead: number; estimated?: boolean; incomplete?: boolean },
  fmt: (n: number) => string,
): string {
  if (figures.fresh + figures.cacheRead <= 0) return figures.incomplete ? "用量不完整" : "";
  const rendered = fmtTokenCount(figures.fresh, figures.cacheRead, fmt);
  return `${figures.estimated ? "~" : ""}${rendered}${figures.incomplete ? "（用量不完整）" : ""}`;
}

/**
 * ≥$0.01 显示 “$1.23”，更小则显示四位小数，再小显示 “<$0.0001”——
 * 真实费用绝不四舍五入成看似为零的 “$0.00”。
 */
export function fmtCost(cost: number): string {
  if (cost > 0 && cost < 0.0001) return "<$0.0001";
  return `$${cost.toFixed(cost >= 0.01 ? 2 : 4)}`;
}

/** 打印/文本展示面的完整（非紧凑）数字样式：区域分组数字。 */
// 跨渲染调用复用同一个格式化器。不传 locale 参数即运行时默认，
// 与 toLocaleString() 语义一致。
const FULL_NUMBER_FORMAT = new Intl.NumberFormat();
export const fmtFull = (n: number): string => FULL_NUMBER_FORMAT.format(n);

/** 紧凑计数，例如 1234 显示为 "1.2K"，1_234_567 显示为 "1.2M"。非正数与非法值由调用方
 * 省略。 */
export function fmtTokensShort(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/**
 * 有 costBudget 时：`$spent/$budget 剩 $remaining`；否则仅 spent（>0）用 fmtCost。
 */
export function fmtCostBudget(spent: number, budget: number | null | undefined): string {
  if (budget == null || !(budget > 0)) {
    return spent > 0 ? fmtCost(spent) : "";
  }
  const remaining = Math.max(0, budget - (spent > 0 ? spent : 0));
  return `${fmtCost(spent > 0 ? spent : 0)}/${fmtCost(budget)} 剩 ${fmtCost(remaining)}`;
}

/** 模型短名（`provider/model` 取斜杠后的部分）；空值返回 undefined。 */
export function shortModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const m = typeof model === "string" ? model : String(model ?? "");
  const slash = m.indexOf("/");
  return slash > 0 ? m.slice(slash + 1) : m;
}
