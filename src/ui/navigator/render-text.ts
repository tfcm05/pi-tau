/** `/workflows` 导航器详情文本渲染（Markdown / diff / code / history）。 */

import {
  getLanguageFromPath,
  renderDiff,
} from "@earendil-works/pi-coding-agent";
import { Markdown, wrapTextWithAnsi, type MarkdownTheme } from "@earendil-works/pi-tui";
import type { WorkflowAgentSnapshot } from "../../infra/runtime/snapshot.js";
import { asText } from "./model.js";
import { NavigatorTextRenderCache } from "./render-cache.js";

function historyLabel(entry: NonNullable<WorkflowAgentSnapshot["history"]>[number]): string {
  if (entry.kind === "toolCall") return entry.toolName ? `助手工具 ${asText(entry.toolName)}` : "助手工具";
  if (entry.role === "tool") return entry.toolName ? `工具 ${asText(entry.toolName)}` : "工具";
  if (entry.kind === "error") return `${asText(entry.role)} 错误`;
  return asText(entry.role);
}

function editCallPath(entry: NonNullable<WorkflowAgentSnapshot["history"]>[number]): string | undefined {
  if (entry.kind !== "toolCall" || entry.toolName !== "edit") return undefined;
  if (typeof entry.path === "string") return entry.path;
  // 兼容更早的持久化历史：当时编辑路径尚未与 JSON 参数封套分开存储。
  try {
    const args = JSON.parse(asText(entry.text)) as { path?: unknown };
    return typeof args.path === "string" ? args.path : undefined;
  } catch {
    return undefined;
  }
}

function writeCallSource(
  entry: NonNullable<WorkflowAgentSnapshot["history"]>[number],
): { path: string; content: string } | undefined {
  if (entry.kind !== "toolCall" || entry.toolName !== "write") return undefined;
  if (typeof entry.path === "string") return { path: entry.path, content: asText(entry.text) };
  // 兼容更早的持久化历史：当时把整个 write 参数封套存为 JSON。
  try {
    const args = JSON.parse(asText(entry.text)) as { path?: unknown; content?: unknown };
    return typeof args.path === "string" && typeof args.content === "string"
      ? { path: args.path, content: args.content }
      : undefined;
  } catch {
    return undefined;
  }
}

/** 为 pi 以原始工具文本（而非 Markdown）存储的历史推断源语言。工具调用
 * 参数是 JSON；文件写入与读取结果按请求路径继承源语言。 */
function historyEntryLanguage(
  history: NonNullable<WorkflowAgentSnapshot["history"]>,
  index: number,
): string | undefined {
  const entry = history[index];
  if (!entry) return undefined;
  if (entry.kind === "toolCall") {
    const write = writeCallSource(entry);
    return write ? (getLanguageFromPath(write.path) ?? "text") : "json";
  }
  if (entry.kind !== "toolResult" || entry.toolName !== "read") return undefined;

  for (let i = index - 1; i >= 0; i--) {
    const call = history[i];
    if (call?.kind !== "toolCall" || call.toolName !== "read") continue;
    try {
      const args = JSON.parse(asText(call.text)) as { path?: unknown };
      return typeof args.path === "string" ? getLanguageFromPath(args.path) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function renderHistoryEntryLines(
  history: NonNullable<WorkflowAgentSnapshot["history"]>,
  index: number,
  width: number,
  markdownTheme: MarkdownTheme | undefined,
  dim: (text: string) => string,
  renderCache?: NavigatorTextRenderCache,
): string[] {
  const entry = history[index];
  // 跳过损坏持久化历史中的 null/原始值元素。
  if (!entry || typeof entry !== "object") return [];
  const write = writeCallSource(entry);
  const editPath = editCallPath(entry);
  const path = write?.path ?? editPath;
  const header = dim(`${historyLabel(entry)}:${path ? ` ${path}` : ""}`);

  // 编辑结果携带与 Pi 内置编辑渲染器相同的面向显示的 diff。用 Pi 原生
  // 颜色、行号与行内高亮渲染它，而不是展示原始替换 JSON。
  if (entry.kind === "toolResult" && entry.toolName === "edit" && typeof entry.diff === "string") {
    return [header, ...renderDiffLines(entry.diff, width, renderCache)];
  }
  if (editPath) return [header];

  const language = historyEntryLanguage(history, index);
  const text = write?.content ?? asText(entry.text);
  return [
    header,
    ...(language
      ? renderCodeLines(text, language, width, markdownTheme, renderCache)
      : renderMarkdownLines(text, width, markdownTheme, renderCache)),
  ];
}

function wrap(text: unknown, width: number): string[] {
  return wrapTextWithAnsi(asText(text), Math.max(1, width));
}

/** 宿主主题可用时把正文渲染为 Markdown。围栏代码块由 pi 的 Markdown
 * 渲染器做语法高亮。 */
export function renderMarkdownLines(
  text: unknown,
  width: number,
  markdownTheme?: MarkdownTheme,
  renderCache?: NavigatorTextRenderCache,
): string[] {
  const safeText = clampRenderText(asText(text));
  if (!markdownTheme) return wrap(safeText, width);
  const renderWidth = Math.max(1, width);
  const key = `md:${renderWidth}:${safeText}`;
  const cached = renderCache?.get(key);
  if (cached) return cached;
  const lines = new Markdown(safeText, 0, 0, markdownTheme).render(renderWidth);
  return renderCache?.set(key, lines, key.length + lines.reduce((sum, line) => sum + line.length, 0)) ?? lines;
}

/** 渲染前防御截断：旧持久化快照里的超大字段（diff/结果/提示词）在导航器
 * 全量渲染时会冻结 TUI 事件循环；源头快照已按 MAX_SNAPSHOT_FIELD_CHARS
 * 截断，这里为磁盘上遗留的旧数据兜底。 */
const MAX_RENDER_TEXT_CHARS = 100_000;
function clampRenderText(text: string): string {
  if (text.length <= MAX_RENDER_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_RENDER_TEXT_CHARS)}…[truncated ${text.length - MAX_RENDER_TEXT_CHARS} chars]`;
}

/** 在导航器受限视口内渲染 Pi 面向显示的编辑 diff，保留其 ANSI 颜色与
 * 行内高亮。 */
export function renderDiffLines(diff: string, width: number, renderCache?: NavigatorTextRenderCache): string[] {
  const renderWidth = Math.max(1, width);
  diff = clampRenderText(diff);
  const key = `diff:${renderWidth}:${diff}`;
  const cached = renderCache?.get(key);
  if (cached) return cached;
  const lines = renderDiff(diff)
    .split("\n")
    .flatMap((line) => wrapTextWithAnsi(`  ${line}`, renderWidth));
  return renderCache?.set(key, lines, key.length + lines.reduce((sum, line) => sum + line.length, 0)) ?? lines;
}

/** 渲染已知语言的源码块，无需 Markdown 围栏（工作流脚本本身可能含反引号）。 */
export function renderCodeLines(
  text: unknown,
  language: string,
  width: number,
  markdownTheme?: MarkdownTheme,
  renderCache?: NavigatorTextRenderCache,
): string[] {
  const safeText = clampRenderText(asText(text));
  const renderWidth = Math.max(1, width);
  const key = `code:${language}:${renderWidth}:${safeText}`;
  const cached = renderCache?.get(key);
  if (cached) return cached;
  const sourceLines = markdownTheme?.highlightCode?.(safeText, language) ?? safeText.split("\n");
  const lines = sourceLines.flatMap((line) => wrapTextWithAnsi(`  ${line}`, renderWidth));
  return renderCache?.set(key, lines, key.length + lines.reduce((sum, line) => sum + line.length, 0)) ?? lines;
}

export function renderResultLines(
  result: unknown,
  width: number,
  markdownTheme?: MarkdownTheme,
  renderCache?: NavigatorTextRenderCache,
): string[] {
  if (result !== undefined && typeof result !== "string") {
    let json: string;
    if (renderCache && typeof result === "object" && result !== null) {
      json = renderCache.stringify(result);
    } else {
      try {
        json = JSON.stringify(result, null, 2) ?? String(result);
      } catch {
        json = String(result);
      }
    }
    return renderCodeLines(json, "json", width, markdownTheme, renderCache);
  }
  return renderMarkdownLines(
    typeof result === "string" ? result : "(无)",
    width,
    markdownTheme,
    renderCache,
  );
}
