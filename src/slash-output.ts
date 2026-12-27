/**
 * 斜杠命令的旁路输出。
 *
 * 这些文字是**命令回显**（帮助、状态、列表），不是对话内容。用
 * `pi.sendMessage` 会把它们写成会话里的 custom message：既显示成一条用户侧的
 * 消息，又可能进模型上下文，把 `/workflows status` 这类查询混进对话历史。
 *
 * 改用 `pi.appendEntry` + 自注册的 entry renderer：
 *  - 条目在 TUI 里照常可见（Renderer 返回 `Text` 组件，宿主把它插到聊天流里）；
 *  - 不参与 LLM 上下文（见 pi 的 `registerEntryRenderer` 契约）；
 *  - 不会伪装成用户消息。
 *
 * 只有「需要模型接着做点什么」的输出（例如 `/goal` 的推进回合）才继续用
 * `sendMessage(..., { triggerTurn: true })`，那是消息，不是回显。
 */

import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 走旁路条目的自定义类型。新增命令回显时在这里登记一次即可。
 *
 * 这里是宿主级的共享能力，不属于某个上层模式：goal 与 workflow 都用同一套
 * 通道。渲染器只需注册一次（见 `registerSlashOutputRenderers`）。
 */
export const SLASH_OUTPUT_TYPES = ["workflows", "workflows-progress", "goal", "worktree", "sandbox", "permission"] as const;

export type SlashOutputType = (typeof SLASH_OUTPUT_TYPES)[number];

/** 从 entry.data 里取文本；形状不对就当没有（渲染器返回 undefined = 不显示）。 */
function readEntryText(data: unknown): string | undefined {
  if (typeof data === "string") return data;
  if (data && typeof data === "object") {
    const text = (data as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return undefined;
}

/** 把一段命令回显追加为会话条目（可见，但不进上下文、不是用户消息）。 */
export function appendSlashOutput(pi: ExtensionAPI, customType: SlashOutputType, text: string): void {
  // 宿主没有条目通道时退回消息：宁可变丑，也不要静默吞掉命令输出。
  if (typeof pi.appendEntry !== "function") {
    pi.sendMessage({ customType, content: text, display: true });
    return;
  }
  pi.appendEntry(customType, { text });
}

/**
 * 注册旁路条目的渲染器。幂等：`registerEntryRenderer` 在宿主里是 Map.set，
 * 重复注册只覆盖同类型，不会抛错。
 */
export function registerSlashOutputRenderers(pi: ExtensionAPI): void {
  // 旧宿主/测试桩可能没有 entry renderer 通道；缺了就不注册（输出会退回消息）。
  if (typeof pi.registerEntryRenderer !== "function") return;
  for (const customType of SLASH_OUTPUT_TYPES) {
    pi.registerEntryRenderer(customType, (entry) => {
      const text = readEntryText(entry.data);
      if (!text) return undefined;
      return new Text(text, 0, 0);
    });
  }
}
