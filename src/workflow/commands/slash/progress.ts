/**
 * `/workflows progress`：底部进度面板的显示首选项。
 *
 * 与 `/workflows` 同一套格式：子命令表（用法 + 一句话说明）、无参数给帮助卡、
 * 输入时有参数提示与分层补全。设置经 `settingsStore` 持久化，下一次实时渲染生效。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  loadWorkflowSettings,
  saveWorkflowSettings,
  type WorkflowSettingsStore,
} from "../../infra/persistence/settings.js";
import { appendSlashOutput } from "../../../slash-output.js";
import type { SubcommandSpec } from "./spec.js";

/** 与 `/workflows` 同一版式的子命令规格。 */
type ProgressSubcommandSpec = SubcommandSpec;

/** 子命令唯一真源：顺序即帮助顺序。 */
export const PROGRESS_SUBCOMMANDS: readonly ProgressSubcommandSpec[] = [
  { name: "compact", aliases: [], usage: "", summary: "每个阶段只列摘要（默认）" },
  { name: "detailed", aliases: [], usage: "", summary: "逐个 agent 展开（数量受 max 限制）" },
  { name: "status", aliases: ["st"], usage: "", summary: "报告当前模式与每阶段上限" },
  { name: "max", aliases: [], usage: "<N>", summary: "详细模式下每阶段最多显示几个 agent（1-1000，默认 8）" },
];

export const PROGRESS_ARGUMENT_HINT = "[compact|detailed|status|max <N>]";


/** 与 `/workflows` 同构的一行速查。 */
export function formatProgressUsageLine(): string {
  return `用法：/workflows progress ${PROGRESS_ARGUMENT_HINT} · 无参数显示当前设置`;
}

/** 对齐列宽的小帮助卡，风格与 `formatWorkflowsHelp` 一致。 */
export function formatProgressHelp(): string {
  const rows = [
    { usage: "/workflows progress", summary: "显示当前设置" },
    ...PROGRESS_SUBCOMMANDS.map((spec) => ({
      usage: spec.usage ? `/workflows progress ${spec.name} ${spec.usage}` : `/workflows progress ${spec.name}`,
      summary: spec.summary,
    })),
  ];
  const width = Math.max(...rows.map((row) => row.usage.length));
  const body = rows.map((row) => `  ${row.usage.padEnd(width)}  ${row.summary}`).join("\n");
  return [
    "底部进度面板 — 控制运行期间那块实时列表显示到什么程度；改动在下一次实时渲染生效。",
    "",
    "用法",
    body,
    "",
    `别名：${PROGRESS_SUBCOMMANDS.filter((s) => s.aliases.length)
      .map((s) => s.aliases.map((alias) => `${s.name} ← ${alias}`).join(" · "))
      .join(" · ")}`,
  ].join("\n");
}

const DEFAULT_SETTINGS_STORE: WorkflowSettingsStore = {
  load: loadWorkflowSettings,
  save: saveWorkflowSettings,
};

export async function handleWorkflowProgress(pi: ExtensionAPI, args: string, settingsStore = DEFAULT_SETTINGS_STORE): Promise<void> {
  const trimmed = args.trim();
  // 命令回显：旁路条目，不是用户消息。
  const say = (content: string) => appendSlashOutput(pi, "workflows-progress", content);
  const spaceIdx = trimmed.indexOf(" ");
  const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (!verb) {
    await say(`${formatProgressHelp()}\n\n当前：${describeCurrent(settingsStore)}`);
    return;
  }

  if (verb === "compact" || verb === "detailed") {
    const saved = persistProgressSettings(settingsStore, { progressPanelMode: verb });
    await say(
      saved
        ? `底部进度面板已设为 ${verb}——下一次实时渲染生效（无需重启）。`
        : `底部进度面板已为本次会话设为 ${verb}，但偏好无法保存。`,
    );
    return;
  }

  if (verb === "max") {
    const current = loadProgressMaxAgents(settingsStore);
    if (!rest) {
      await say(`详细模式每个阶段最多显示 ${current} 个 agent。用法：/workflows progress max <1-1000>`);
      return;
    }
    const n = Number.parseInt(rest, 10);
    if (!Number.isFinite(n) || n < 1) {
      await say(`无效的值 "${rest}"。用法：/workflows progress max <1-1000>（不小于 1 的整数）`);
      return;
    }
    const clamped = Math.min(1000, n);
    const saved = persistProgressSettings(settingsStore, { progressPanelMaxAgents: clamped });
    await say(
      saved
        ? `详细模式现在每个阶段最多显示 ${clamped} 个 agent。`
        : `已设为 ${clamped}（仅本次会话），但偏好无法保存。`,
    );
    return;
  }

  if (verb === "status" || verb === "st") {
    await say(describeCurrent(settingsStore));
    return;
  }

  await say(`未知子命令 "${verb}"。${formatProgressUsageLine()}`);
}

function describeCurrent(settingsStore: WorkflowSettingsStore): string {
  return `当前：${loadProgressMode(settingsStore)} · 每阶段最多 ${loadProgressMaxAgents(settingsStore)} 个 agent`;
}

function persistProgressSettings(
  settingsStore: WorkflowSettingsStore,
  settings: Parameters<WorkflowSettingsStore["save"]>[0],
): boolean {
  try {
    settingsStore.save(settings);
    return true;
  } catch {
    return false;
  }
}

function loadProgressMode(settingsStore: WorkflowSettingsStore): "compact" | "detailed" {
  try {
    return settingsStore.load().progressPanelMode ?? "compact";
  } catch {
    return "compact";
  }
}

function loadProgressMaxAgents(settingsStore: WorkflowSettingsStore): number {
  try {
    return settingsStore.load().progressPanelMaxAgents ?? 8;
  } catch {
    return 8;
  }
}
