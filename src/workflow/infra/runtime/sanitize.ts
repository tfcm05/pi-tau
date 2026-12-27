/**
 * 渲染安全的文本净化（ANSI 转义与终端控制序列）。
 *
 * agent 结果与已保存工作流 JSON 是低信任输入（模型输出可能被提示注入、
 * 仓库分发的 saved 工作流可能夹带终端控制序列）。在写入日志、snapshot
 * 与命令面板渲染之前统一剥离：
 *   - ANSI 转义序列（CSI / OSC-8 超链接 / 终端控制），复用 pi-tui 的
 *     stripTerminalSequences；
 *   - 残余裸 ESC 与 C0 控制（保留 tab/LF/CR 合法排版字符）；
 *   - C1 控制区（\u007F-\u009F）与 Unicode 格式字符（\p{Cf}，含双向
 *     文本控制符，防止 RTL 覆盖伪造显示）。
 *
 * 刻意保留 diff 渲染所需的 ANSI（行渲染逐行处理颜色），
 * 因此本函数只用于展示/日志边界，不用于 diff 源码行。
 */

import { stripTerminalSequences } from "@earendil-works/pi-tui";

/** C0 控制（除 tab/LF/CR）、C1 控制与 Unicode 格式字符。 */
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Cf}]/gu;

/** 剥离终端控制序列与双向/格式字符，仅保留可安全渲染的文本。 */
export function sanitizeRenderText(text: string): string {
  return stripTerminalSequences(String(text)).replace(CONTROL_RE, "");
}

/** 校验文本是否含任何控制/格式字符（用于 meta 之类直接拒绝的边界）。 */
export function hasControlCharacters(text: string): boolean {
  return CONTROL_RE.test(String(text));
}

/** 截断到 `cap` 个字符并附上被截掉的字符数。 */
export function truncateWithMarker(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}…[truncated ${text.length - cap} chars]`;
}
