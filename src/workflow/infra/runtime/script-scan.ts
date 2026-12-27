/**
 * workflow 脚本文本扫描：把脚本读成「可能发生的 `agent()` 调用」清单。
 *
 * 纯文本级，不执行脚本。用途是运行期 UI 的「计划 roster」：顶层顺序
 * `await agent(...)` 只有在调用发生时才产生 agent 行，面板因此只能显示当前一个；
 * 静态扫描给出全貌（见 `roster.ts`）。
 *
 * 刻意保守：
 *  - 注释与字符串里的 `agent(` 不算调用；
 *  - `label` 允许字面量与模板字面量；模板字面量的值运行时才算得出，
 *    所以该调用只记「字段存在」，字面身份留空，由投影层标成 dynamic。
 */

export interface ScriptAgentCall {
  /** `agent(` 中标识符的偏移，便于报错定位。 */
  at: number;
  /** 扫描到的第 n 个裸 `agent()` 调用，从 0 起。 */
  index: number;
  /** `label:` 字面量；模板字面量或非常量表达式为 undefined。 */
  literalLabel?: string;
  /** `agentType:` 字面量；模板字面量或非常量表达式为 undefined。它不影响身份，故不参与 dynamic 判定。 */
  literalAgentType?: string;
  /** 该调用生效的 phase 标题：取它之前最近一个顶层 `phase('…')` 的字面量。 */
  phase?: string;
}

export interface ScriptAgentScan {
  calls: ScriptAgentCall[];
  /** 脚本里出现的 phase 标题（按出现顺序，只收字面量）。 */
  phases: string[];
  /**
   * 是否含「身份运行时才定」的调用（`label: \`…\``、`label: 'Task-' + i` 等）。
   * 为 true 时静态清单只是下限，UI 必须标注而不是假装精确。
   */
  dynamic: boolean;
}

const isIdentStart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z_$]/u.test(ch);
const isIdentPart = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);

function skipToEol(script: string, i: number): number {
  const nl = script.indexOf("\n", i);
  return nl === -1 ? script.length : nl + 1;
}

function skipBlockComment(script: string, i: number): number {
  const end = script.indexOf("*/", i + 2);
  return end === -1 ? script.length : end + 2;
}

/** 跳过带引号的字符串；模板字面量按整段跳过（嵌套 `${}` 不展开）。 */
function skipString(script: string, i: number): number {
  const quote = script[i];
  let j = i + 1;
  while (j < script.length) {
    const ch = script[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === quote) return j + 1;
    j++;
  }
  return script.length;
}

/** 从 `(` 起配平到对应的 `)`，跳过字符串与注释。 */
function matchParen(script: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < script.length) {
    const ch = script[i];
    if (ch === "/" && script[i + 1] === "/") {
      i = skipToEol(script, i);
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      i = skipBlockComment(script, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(script, i);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return script.length;
}

/**
 * 在参数串里找顶层 `key:`（不做嵌套对象还原，值只看紧随其后的字面量）。
 * 只在 agent 选项对象的第一层找。
 */
function findOptionLiteral(args: string, field: string): { has: boolean; literal?: string } {
  let i = 0;
  while (i < args.length) {
    const ch = args[i];
    if (ch === "/" && args[i + 1] === "/") {
      i = skipToEol(args, i);
      continue;
    }
    if (ch === "/" && args[i + 1] === "*") {
      i = skipBlockComment(args, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(args, i);
      continue;
    }
    if (isIdentPart(ch) || ch === "_" || ch === "$") {
      let j = i;
      while (j < args.length && isIdentPart(args[j])) j++;
      const word = args.slice(i, j);
      if (word !== field) {
        i = j;
        continue;
      }
      let k = j;
      while (k < args.length && /\s/u.test(args[k] ?? "")) k++;
      if (args[k] !== ":") {
        i = j;
        continue;
      }
      k++;
      while (k < args.length && /\s/u.test(args[k] ?? "")) k++;
      const quote = args[k];
      if (quote === '"' || quote === "'") {
        const end = skipString(args, k);
        // 去掉引号本体；转义很少见，保持原样即可（键必须精确匹配）。
        return { has: true, literal: args.slice(k + 1, Math.max(k + 1, end - 1)) };
      }
      // 模板字面量 / 表达式：字段存在但值运行时才定。
      return { has: true };
    }
    i++;
  }
  return { has: false };
}

/** 裸 `ident(` 调用（排除 `x.ident(` 成员访问）：返回 `(` 的偏移，不是调用则 -1。 */
function bareCallOpen(script: string, i: number, ident: string): number {
  if (!isIdentStart(script[i] ?? "")) return -1;
  if (!script.startsWith(ident, i)) return -1;
  if (isIdentPart(script[i + ident.length])) return -1;
  if (script[i - 1] === ".") return -1;
  let after = i + ident.length;
  while (after < script.length && /\s/u.test(script[after] ?? "")) after++;
  return script[after] === "(" ? after : -1;
}

/** 扫出脚本里所有裸 `agent(...)` 调用及其 label / phase。 */
export function scanScriptAgentCalls(script: string): ScriptAgentScan {
  const calls: ScriptAgentCall[] = [];
  const phases: string[] = [];
  let currentPhase: string | undefined;
  let dynamic = false;
  let i = 0;
  while (i < script.length) {
    const ch = script[i] ?? "";
    if (ch === "/" && script[i + 1] === "/") {
      i = skipToEol(script, i);
      continue;
    }
    if (ch === "/" && script[i + 1] === "*") {
      i = skipBlockComment(script, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(script, i);
      continue;
    }
    const phaseOpen = bareCallOpen(script, i, "phase");
    if (phaseOpen !== -1) {
      const end = matchParen(script, phaseOpen);
      const literal = firstStringLiteral(script.slice(phaseOpen + 1, end));
      // `phase(someVar)` 的标题运行时才定：后续调用不能再挂到上一个阶段上。
      currentPhase = literal;
      if (literal !== undefined) phases.push(literal);
      i = end + 1;
      continue;
    }
    const agentOpen = bareCallOpen(script, i, "agent");
    if (agentOpen !== -1) {
      const end = matchParen(script, agentOpen);
      const inner = script.slice(agentOpen + 1, end);
      const label = findOptionLiteral(inner, "label");
      // agentType 只是标签，不参与身份判定，因此不影响 dynamic。
      const agentType = findOptionLiteral(inner, "agentType");
      if (label.literal === undefined) dynamic = true;
      calls.push({
        at: i,
        index: calls.length,
        literalLabel: label.literal,
        literalAgentType: agentType.literal,
        phase: currentPhase,
      });
      i = end + 1;
      continue;
    }
    i++;
  }
  return { calls, phases, dynamic };
}

/** 参数串开头的第一个字符串字面量（`phase('x')` 的标题）。 */
function firstStringLiteral(args: string): string | undefined {
  let i = 0;
  while (i < args.length && /\s/u.test(args[i] ?? "")) i++;
  const quote = args[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  const end = skipString(args, i);
  const body = args.slice(i + 1, Math.max(i + 1, end - 1));
  // 模板字面量里有 `${` 时标题是运行时拼接出来的，不能当字面量用。
  if (quote === "`" && body.includes("${")) return undefined;
  return body;
}
