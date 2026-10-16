/** `/workflows` 导航器按键映射。 */

import type { NavigatorModel } from "./model.js";
import type { NavigatorState } from "./state.js";
import type { ViewKind } from "./types.js";

/** 按键应做什么。从解析出的按键 id 到动作的纯映射。 */
export type NavAction =
  | { type: "move"; delta: number }
  | { type: "page"; direction: -1 | 1 }
  | { type: "jump"; edge: "start" | "end" }
  | { type: "toggleTail" }
  | { type: "togglePager" }
  | { type: "openPager" }
  | { type: "drill" }
  | { type: "back" }
  | { type: "close" }
  | { type: "pause" }
  | { type: "stop" }
  | { type: "restart" }
  | { type: "save" }
  | { type: "deleteSaved" }
  | { type: "deleteRun" }
  | { type: "filter" }
  | { type: "rename" }
  | { type: "timeline" }
  | { type: "forkJournal" }
  | { type: "rerunFrom" }
  | { type: "rerunFromFailed" }
  | { type: "worktreeCleanup" }
  | { type: "openLog" }
  | { type: "openPolicy" }
  | { type: "openSealedPolicy" }
  | { type: "resetCheckpoint" }
  | { type: "none" };

export function keyToAction(keyId: string | undefined, kind: ViewKind, itemKind?: "run" | "saved"): NavAction {
  switch (keyId) {
    case "up":
      return { type: "move", delta: -1 };
    case "down":
      return { type: "move", delta: 1 };
    case "k":
      return { type: "move", delta: -1 };
    case "j":
      return { type: "move", delta: 1 };
    case "pageUp":
    case "ctrl+u":
    case "ctrl+b":
      return { type: "page", direction: -1 };
    case "pageDown":
    case "ctrl+d":
    case "ctrl+f":
      return { type: "page", direction: 1 };
    case "space":
      return kind === "detail" || kind === "savedDetail" ? { type: "page", direction: 1 } : { type: "none" };
    case "home":
    case "g":
      return { type: "jump", edge: "start" };
    case "end":
    case "G":
    case "shift+g":
      return { type: "jump", edge: "end" };
    case "t":
      return kind === "detail" ? { type: "toggleTail" } : { type: "none" };
    case "enter":
    case "return":
      if (kind === "detail") return { type: "togglePager" };
      if (kind === "savedDetail") return { type: "none" };
      return { type: "drill" };
    case "right":
      if (kind === "detail") return { type: "openPager" };
      if (kind === "savedDetail") return { type: "none" };
      return { type: "drill" };
    case "escape":
    case "esc":
    case "left":
      return { type: "back" };
    case "q":
      return { type: "close" };
    case "p":
      return { type: "pause" };
    case "x":
      if (kind === "savedDetail" || itemKind === "saved") return { type: "deleteSaved" };
      return { type: "stop" };
    case "/":
      return kind === "runs" ? { type: "filter" } : { type: "none" };
    case "r":
      // timeline：从选中行重跑；saved：重命名；其余：重启新 run
      if (kind === "timeline") return { type: "rerunFrom" };
      return kind === "savedDetail" || itemKind === "saved" ? { type: "rename" } : { type: "restart" };
    case "s":
      if (itemKind === "saved") return { type: "none" };
      return { type: "save" };
    case "T":
    case "shift+t":
      return kind === "savedDetail" ? { type: "none" } : { type: "timeline" };
    case "f":
      return kind === "runs" || kind === "phases" || kind === "agents" || kind === "timeline"
        ? { type: "forkJournal" }
        : { type: "none" };
    case "w":
      return kind === "runs" || kind === "phases" || kind === "agents" || kind === "detail" || kind === "timeline"
        ? { type: "worktreeCleanup" }
        : { type: "none" };
    case "d":
      // 删 run（二次确认）；saved 仍用 x。worktree 面板的 d 在 open.ts 先拦截。
      if (kind === "savedDetail" || itemKind === "saved") return { type: "none" };
      return { type: "deleteRun" };
    case "R":
    case "shift+r":
      // 从失败步 forceLive（≠ 小写 r 重启 / ≠ timeline 小写 r）
      // timeline 上不改映射（保留小写 r = rerunFrom）
      if (kind === "runs" || kind === "phases" || kind === "agents" || kind === "detail") {
        return { type: "rerunFromFailed" };
      }
      return { type: "none" };
    case "l":
      // 只读打开 .log（有 runId 的浏览视图；mode 门闩在 open.ts）
      if (kind === "savedDetail") return { type: "none" };
      return { type: "openLog" };
    case "o":
      // 只读打开 .policy.jsonl（不是 HMAC 校验）
      if (kind === "savedDetail") return { type: "none" };
      return { type: "openPolicy" };
    case "y":
      // 只读打开密封 policies/<taskKey>.json（≠ o 的拒绝审计 jsonl）
      if (kind === "savedDetail") return { type: "none" };
      return { type: "openSealedPolicy" };
    case "H":
    case "shift+h":
      // M8：清除未结算 HITL（≠ R forceLive / ≠ r 重启）；门闩在 open.ts
      if (kind === "savedDetail" || itemKind === "saved") return { type: "none" };
      if (kind === "runs" || kind === "phases" || kind === "agents" || kind === "detail" || kind === "timeline") {
        return { type: "resetCheckpoint" };
      }
      return { type: "none" };
    default:
      return { type: "none" };
  }
}

export function currentCount(state: NavigatorState, model: NavigatorModel): number {
  if (state.mode === "worktreeCleanup") return state.worktreeRows.length;
  if (state.mode === "filePager") return state.filePager?.lines.length ?? 0;
  if (state.kind === "runs") return model.visible(state.filter).items.length;
  if (state.kind === "phases" && state.runId) return model.phases(state.runId).length;
  if (state.kind === "agents" && state.runId && state.phase) return model.agents(state.runId, state.phase).length;
  if (state.kind === "timeline" && state.runId) return model.studio(state.runId)?.timeline.length ?? 0;
  return 0;
}

import type { OverlayAnchor } from "@earendil-works/pi-tui";

