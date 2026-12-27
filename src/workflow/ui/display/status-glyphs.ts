/**
 * run 状态与 agent 状态共用的字形表。
 *
 * 两套枚举名字不同（run 说 completed/failed/aborted，agent 说 done/error/skipped），
 * 但同一件事必须用同一个字形——否则同一个「运行中」在面板里是 ●、在 `/workflows` 里是 ◆。
 */

/** 未开始 / 进行中 / 暂停 / 成功 / 失败 / 跳过。 */
export const STATUS_GLYPH: Readonly<Record<string, string>> = {
  pending: "·",
  queued: "·",
  running: "◆",
  paused: "⏸",
  detached: "⏸",
  completed: "✓",
  done: "✓",
  failed: "✗",
  error: "✗",
  aborted: "⊘",
  skipped: "⊘",
};

export function statusGlyph(status: string): string {
  return STATUS_GLYPH[status] ?? "·";
}
