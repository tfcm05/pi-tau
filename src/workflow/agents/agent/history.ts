/**
 * Agent 历史压缩逻辑；条目形状本身住在 `infra/runtime/agent-history.ts`
 * （workflow 运行状态、展示快照与持久化记录共同消费）。
 */

import type { SessionProjection } from "@earendil-works/pi-coding-agent";
import type { AgentHistoryEntry } from "../../infra/runtime/agent-history.js";
import { asRecord } from "../../infra/runtime/records.js";
export interface AgentHistoryOptions {
  maxEntries?: number;
  maxTextChars?: number;
  maxTotalChars?: number;
  /** 只为已经持久化的投影消息提供原生会话条目 id。 */
  entryIdOf?: (message: unknown) => string | undefined;
}

/** 投影已经给出精确的原始会话条目，不靠文本、时间戳或运行态对象猜归属。 */
export function compactProjectedAgentHistory(
  live: readonly unknown[],
  projection?: SessionProjection,
  nativeEntryId?: (message: object) => string | undefined,
): AgentHistoryEntry[] {
  if (!projection?.messages.length) return compactAgentHistory(live);
  if (nativeEntryId) {
    const projected = new Set<unknown>(projection.messages);
    return compactAgentHistory([...projection.messages, ...live.filter((message) => !projected.has(message))], {
      entryIdOf: (message) => projected.has(message) ? nativeEntryId(message as object) : undefined,
    });
  }
  const entryIds = new Map<unknown, string>();
  for (const { sourceEntry, messages } of projection.entries) {
    for (const message of messages) entryIds.set(message, sourceEntry.id);
  }
  const tail = live.filter((message) => !entryIds.has(message));
  return compactAgentHistory([...projection.messages, ...tail], {
    entryIdOf: (message) => entryIds.get(message),
  });
}

const DEFAULT_MAX_ENTRIES = 40;
const DEFAULT_MAX_TEXT_CHARS = 2000;
const DEFAULT_MAX_TOTAL_CHARS = 20000;

export function compactAgentHistory(messages: readonly unknown[], options: AgentHistoryOptions = {}): AgentHistoryEntry[] {
  const maxEntries = positiveInt(options.maxEntries, DEFAULT_MAX_ENTRIES);
  const maxTextChars = positiveInt(options.maxTextChars, DEFAULT_MAX_TEXT_CHARS);
  const maxTotalChars = positiveInt(options.maxTotalChars, DEFAULT_MAX_TOTAL_CHARS);
  const entries: AgentHistoryEntry[] = [];

  for (const raw of messages) {
    const message = asRecord(raw);
    if (!message) continue;
    const role = message.role;
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
    // 同一条消息拆成多个展示条目时共用它所属的持久化 entry id（重跑分叉点）。
    const entryId = options.entryIdOf?.(raw);
    const push = (entry: AgentHistoryEntry) => {
      entries.push(entryId ? { ...entry, entryId } : entry);
    };

    if (role === "user") {
      const text = textFromContent(message.content);
      if (text.trim()) push({ role: "user", kind: "text", text, timestamp });
      continue;
    }

    if (role === "assistant") {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        const block = asRecord(part);
        if (!block || typeof block.type !== "string") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          push({ role: "assistant", kind: "text", text: block.text, timestamp });
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          const args = asRecord(block.arguments);
          const filePath =
            (block.name === "write" || block.name === "edit") && typeof args?.path === "string" ? args.path : undefined;
          const writeContent =
            block.name === "write" && filePath && typeof args?.content === "string" ? args.content : undefined;
          push({
            role: "assistant",
            kind: "toolCall",
            toolName: block.name,
            // write 的 JSON 外壳既冗长又可能被截断成无效 JSON，
            // 故直接保留其内容，让分页器按代码渲染。
            // edit 调用保留路径，使分页器能把该调用的紧凑头部
            // 与结果中原生的 Pi diff 配对展示。
            text: writeContent ?? stringifyCompact(block.arguments ?? {}),
            path: filePath,
            timestamp,
          });
        }
      }
      if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
        push({ role: "assistant", kind: "error", text: message.errorMessage, isError: true, timestamp });
      }
      continue;
    }

    if (role === "toolResult") {
      const toolName = typeof message.toolName === "string" ? message.toolName : undefined;
      const text = textFromContent(message.content) || "(no text output)";
      const details = asRecord(message.details);
      const diff = toolName === "edit" && typeof details?.diff === "string" ? details.diff : undefined;
      push({
        role: "tool",
        kind: message.isError ? "error" : "toolResult",
        toolName,
        text,
        diff,
        isError: Boolean(message.isError),
        timestamp,
      });
    }
  }

  return fitEntries(entries, maxEntries, maxTextChars, maxTotalChars);
}

function fitEntries(
  entries: AgentHistoryEntry[],
  maxEntries: number,
  maxTextChars: number,
  maxTotalChars: number,
): AgentHistoryEntry[] {
  const fitted: AgentHistoryEntry[] = [];
  let total = 0;

  for (const entry of entries.slice(-maxEntries).reverse()) {
    const remaining = maxTotalChars - total;
    if (remaining <= 0) break;

    // 编辑差异是该条目的主要展示内容。把它限制在相同的单条上限
    // 与总量上限内，可防止 EditToolDetails 借大文件绕过历史压缩。
    let entryBudget = Math.min(maxTextChars, remaining);
    const diff = entry.diff ? truncateText(entry.diff, entryBudget) : undefined;
    entryBudget -= diff?.length ?? 0;
    const text = truncateText(entry.text, entryBudget);
    fitted.unshift({ ...entry, text, diff });
    total += text.length + (diff?.length ?? 0);
  }

  return fitted;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const block = asRecord(part);
      return block?.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("");
}

function stringifyCompact(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 20) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 20)}... [truncated]`;
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

