/**
 * workflow 运行的底部进度面板首选项命令：
 *  - `/workflows-progress compact|detailed|status`——切换（或报告）面板模式。
 *  - `/workflows-progress max <1-1000>`——在详细模式中限制每个阶段显示的 agent 数。
 *
 * 两者都经 `settingsStore` 持久化，并在下一次实时运行生效（面板实时读取其设置），
 * 因此无需重启会话。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  loadWorkflowSettings,
  saveWorkflowSettings,
  type WorkflowSettingsStore,
} from "../../infra/persistence/settings.js";

export function registerWorkflowProgressCommands(
  pi: ExtensionAPI,
  settingsStore: WorkflowSettingsStore = DEFAULT_SETTINGS_STORE,
): void {
  pi.registerCommand?.("workflows-progress", {
    description: "底部进度面板：compact | detailed | status | max <N>",
    async handler(args: string, _ctx) {
      const trimmed = args.trim();
      const say = (content: string) => pi.sendMessage({ customType: "workflows-progress", content, display: true });
      const spaceIdx = trimmed.indexOf(" ");
      const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      if (verb === "compact" || verb === "detailed") {
        const saved = persistProgressSettings(settingsStore, { progressPanelMode: verb });
        await say(
          saved
            ? `底部进度面板已设为 ${verb}——在下一次实时运行渲染时生效（无需重启）。`
            : `底部进度面板已为本次会话设为 ${verb}，但偏好无法保存。`,
        );
        return;
      }

      if (verb === "max") {
        if (!rest) {
          await say(
            `详细进度每个阶段最多显示 ${loadProgressMaxAgents(settingsStore)} 个 agent。用法：/workflows-progress max <1-1000>`,
          );
          return;
        }
        const n = Number.parseInt(rest, 10);
        if (!Number.isFinite(n) || n < 1) {
          await say(`无效的值 "${rest}"。用法：/workflows-progress max <1-1000>（不小于 1 的整数）。`);
          return;
        }
        const clamped = Math.min(1000, n);
        const saved = persistProgressSettings(settingsStore, { progressPanelMaxAgents: clamped });
        await say(
          saved
            ? `详细进度现在每个阶段最多显示 ${clamped} 个 agent。`
            : `已设为 ${clamped}（仅本次会话），但偏好无法保存。`,
        );
        return;
      }

      await say(
        `底部进度面板当前为 ${loadProgressMode(settingsStore)}，每个阶段最多显示 ${loadProgressMaxAgents(settingsStore)} 个 agent。用法：/workflows-progress compact | detailed | status | max <1-1000>`,
      );
    },
  });
}

const DEFAULT_SETTINGS_STORE: WorkflowSettingsStore = {
  load: loadWorkflowSettings,
  save: saveWorkflowSettings,
};

function persistProgressSettings(settingsStore: WorkflowSettingsStore, settings: Parameters<WorkflowSettingsStore["save"]>[0]): boolean {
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
