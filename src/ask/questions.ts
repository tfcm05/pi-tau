/**
 * 询问（ask）：向用户提出一个必要缺失的事实或偏好，不用于批准或索取机密。
 *
 * 底层模块：不依赖 goal 或其他上层状态——谁把它挂进工具、什么时候问，
 * 由上层决定。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

type Host = Pick<ExtensionContext, "ui" | "mode" | "hasUI">;
export const ASK = "ask";
export const LATER = "稍后决定";
const CUSTOM = "自己填写";
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: "^[^\\x00-\\x1F\\x7F-\\x9F]+$" });
export const questionSchema = Type.Object({
  question: text(500),
  options: Type.Optional(Type.Array(Type.Object({
    label: text(60), description: text(180), recommended: Type.Optional(Type.Boolean()),
  }), { minItems: 2, maxItems: 3 })),
});
export type Question = Static<typeof questionSchema>;

export function validateQuestion(input: Question): void {
  const choices = input.options ?? [];
  if (!input.question.trim() || choices.some(o => !o.label.trim() || !o.description.trim()) ||
      new Set(choices.map(o => o.label.trim())).size !== choices.length || choices.filter(o => o.recommended).length > 1) {
    throw new Error("问题和选项不能为空，选项名称不能重复，最多推荐一项。");
  }
}
function items(q: Question): string[] {
  return (q.options ?? []).map((o, i) => `${i + 1}. ${o.label}${o.recommended ? "（推荐）" : ""} · ${o.description}`);
}
export function describeQuestion(q: Question): string {
  return [q.question, ...items(q)].join("\n");
}

export async function ask(ctx: Host, q: Question, signal?: AbortSignal): Promise<string | undefined> {
  if (!ctx.hasUI || signal?.aborted) return;
  const options = items(q);
  if (options.length) {
    const choice = await ctx.ui.select(q.question, [...options, CUSTOM, LATER], { signal });
    if (signal?.aborted || !choice) return;
    if (choice !== CUSTOM) return q.options?.[options.indexOf(choice)]?.label;
  }
  const value = (await ctx.ui.input(q.question, "输入回答，Esc 稍后再答", { signal }))?.trim();
  if (value && value.length > 2000) throw new Error("回答不能超过 2000 字符。");
  return value || undefined;
}
