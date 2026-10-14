/** 是否值得在写 Tasks / 落盘前先问清。 */

const MULTI_HINT =
  /(?:并且|以及|同时|分别|还有|另外|and\b|then\b|also\b|;\s*|，\s*以及|、)/i;

/** 路径或模块感：多处改动更需要澄清范围。 */
const PATH_HINT = /(?:src\/|lib\/|app\/|\.ts\b|\.js\b|\.py\b|包|模块|目录|路由)/i;

/**
 * 短、单焦点的任务可跳过澄清；长任务、多子句或明显多文件时先 [PLAN ASK]/[PLAN CHOOSE]。
 */
export function needsClarification(task: string): boolean {
  const t = task.trim();
  if (t.length < 12) return false;
  if (t.length >= 80) return true;
  const clauses = t.split(/[;；。！？?\n]/).map((s) => s.trim()).filter(Boolean);
  if (clauses.length >= 3) return true;
  if (MULTI_HINT.test(t) && t.length >= 28) return true;
  if (PATH_HINT.test(t) && MULTI_HINT.test(t)) return true;
  return false;
}
