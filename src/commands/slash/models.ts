/**
 * `/workflows-models` 命令处理器。
 *
 * 通过 Pi 内置的 `ctx.ui.select()`、`ctx.ui.confirm()` 与 `ctx.ui.notify()`
 * 让用户查看和管理 workflow 的模型档位。
 *
 * 模型选择取自宿主会话的共享模型注册表，因此用户能看到 Pi 可达的每个提供方，
 * 包括扩展注册的提供方（如 `ollama-cloud`）。
 *
 * 每个档位只有一个模型规格字符串，可带 Pi CLI 风格思考后缀，
 * 如 `openai-codex/gpt-5.5:xhigh`。编辑时先选模型，再选可选思考级别。
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { listAvailableModelSpecs, listAvailableModels } from "../../infra/models/registry.js";
import {
  formatModelSpecWithThinking,
  type ModelThinkingLevel,
  splitModelSpecThinking,
  THINKING_LEVELS,
} from "../../infra/models/spec.js";
import {
  buildDefaultTierConfig,
  getModelTierConfigPath,
  getProjectModelTierConfigPath,
  loadModelTierConfig,
  type ModelTierConfig,
  saveModelTierConfig,
  sortedTierNames,
} from "../../infra/models/tier.js";

/**
 * 向 Pi 注册 `/workflows-models` 命令。
 */
export function registerWorkflowModelsCommand(pi: ExtensionAPI): void {
  pi.registerCommand("workflows-models", {
    description: "查看并编辑 workflow 使用的模型档位（small、medium、big）",
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();

      // 加载已保存配置，否则在可用模型间构建内存默认分布；注册表为空时回退当前 Pi 模型，
      // 保证档位仍可用。须显式传入宿主会话注册表：自 pi 0.80.8 起，listAvailableModels()
      // 内部无注册表回退会异步初始化，首次调用常返回 []，默认档位会从空列表排出。
      const cwd = ctx.cwd || process.cwd();
      const globalPath = getModelTierConfigPath();
      const projectPath = getProjectModelTierConfigPath(cwd);
      let scope: "global" | "project" = existsSync(projectPath) ? "project" : "global";
      const currentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const defaults = () => buildDefaultTierConfig(currentModel, listAvailableModels(ctx.modelRegistry));
      const loadForScope = (next: "global" | "project"): ModelTierConfig => {
        if (next === "project") {
          return loadModelTierConfig({ cwd }) ?? defaults();
        }
        return loadModelTierConfig(globalPath) ?? defaults();
      };
      let config = loadForScope(scope);
      let dirty = false;

      const ensureFresh = (cfg: typeof config) => {
        config = cfg;
        dirty = true;
      };

      // eslint-disable-next-line no-constant-condition
      while (true) {
        const tiers = sortedTierNames(config);
        const menuOptions: string[] = [];

        menuOptions.push(scope === "project" ? "编辑项目档位" : "编辑全局档位");
        menuOptions.push("─".repeat(30));
        for (const name of tiers) {
          const model = config.tiers[name];
          menuOptions.push(`${name} 档位：${model}`);
        }
        menuOptions.push("─".repeat(30));

        menuOptions.push(scope === "project" ? "切换到全局" : "切换到项目");
        menuOptions.push("重置为默认");
        menuOptions.push(dirty ? "保存并退出" : "退出");

        const choice = await ctx.ui.select(`模型档位配置（${scope === "project" ? "项目" : "全局"}）`, menuOptions);

        if (!choice) break;

        if (choice === "编辑全局档位" || choice === "编辑项目档位") {
          continue;
        }

        // 处理 "<档位名> 档位：<model>" 选项
        for (const name of tiers) {
          if (choice.startsWith(`${name} 档位：`)) {
            const updatedTiers = await editSingleTier(ctx, config.tiers, name);
            if (updatedTiers !== null) {
              ensureFresh({ ...config, tiers: updatedTiers });
            }
            break;
          }
        }

        if (choice === "切换到全局" || choice === "切换到项目") {
          const nextScope = choice === "切换到项目" ? "project" : "global";
          if (nextScope === scope) continue;
          if (dirty) {
            const confirmed = await ctx.ui.confirm("切换范围", "未保存的修改将丢弃。继续？");
            if (!confirmed) continue;
          }
          scope = nextScope;
          config = loadForScope(scope);
          dirty = false;
          continue;
        }

        if (choice === "重置为默认") {
          const confirmed = await ctx.ui.confirm(
            "重置模型档位",
            "将按可用模型列表重置档位。是否继续？",
          );
          if (confirmed) {
            ensureFresh(buildDefaultTierConfig(currentModel, listAvailableModels(ctx.modelRegistry)));
            ctx.ui.notify("档位已重置为默认，保存并退出后生效。", "info");
          }
        }

        if (choice === "保存并退出" || choice === "退出") {
          if (choice === "保存并退出") {
            saveModelTierConfig(config, scope === "project" ? projectPath : globalPath);
            ctx.ui.notify(scope === "project" ? "项目模型档位已保存。" : "模型档位已保存。", "info");
          }
          break;
        }
      }
    },
  });
}

const DEFAULT_THINKING_CHOICE = "默认思考级别（跟随会话设置）";
const THINKING_CHOICES = [DEFAULT_THINKING_CHOICE, ...THINKING_LEVELS] as const;

function fromThinkingChoice(choice: string | undefined): ModelThinkingLevel | undefined {
  return THINKING_LEVELS.find((level) => level === choice);
}

/**
 * 单个档位的交互式编辑器：可滚动模型列表，再选思考级别。
 *
 * 用 `ctx.ui.custom()` + Pi TUI `SelectList`（类似 `/advisor`），标题显示当前基础模型。
 * 选完模型后可设 Pi CLI 风格思考后缀，或沿用会话默认。
 *
 * 返回更新后的档位映射；未改动则返回 null。
 */
export async function editSingleTier(
  ctx: ExtensionCommandContext,
  tiers: Record<string, string>,
  tierName: string,
): Promise<Record<string, string> | null> {
  const available = listAvailableModelSpecs(ctx.modelRegistry);
  const knownSpecs = available.length > 0 ? available : undefined;
  const current = tiers[tierName];
  const currentParts = splitModelSpecThinking(current, knownSpecs);

  const items: SelectItem[] = available.map((m) => ({ value: m, label: m }));

  const selectedModel = await ctx.ui.custom<string | null>((tui: TUI, theme: Theme, _keybindings, done) => {
    const container = new Container();

    const titleText = current
      ? `为 "${tierName}" 选择模型（当前：${current}）`
      : `为 "${tierName}" 选择模型`;
    container.addChild(new Text(theme.fg("accent", titleText), 1, 0));
    container.addChild(new Spacer(1));

    const selectTheme: SelectListTheme = {
      selectedPrefix: (t: string) => theme.bg("selectedBg", theme.fg("accent", t)),
      selectedText: (t: string) => theme.bg("selectedBg", theme.bold(t)),
      description: (t: string) => theme.fg("muted", t),
      scrollInfo: (t: string) => theme.fg("dim", t),
      noMatch: (t: string) => theme.fg("warning", t),
    };

    const selectList = new SelectList(items, 12, selectTheme);

    // 规格带 :thinking 后缀时仍预选基础模型。
    if (currentParts.modelSpec) {
      const idx = items.findIndex((i) => i.value === currentParts.modelSpec);
      if (idx >= 0) selectList.setSelectedIndex(idx);
    }

    selectList.onSelect = (item) => done(item.value);
    selectList.onCancel = () => done(null);

    container.addChild(selectList);
    container.addChild(new Spacer(1));
    container.addChild(
      new Text(theme.fg("dim", "↑↓ 选择  enter 确认  esc 取消  · 之后选择思考级别"), 1, 0),
    );

    return {
      render: (w: number) => container.render(w),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => {
        selectList.handleInput(data);
        tui.requestRender();
      },
    };
  });

  if (!selectedModel) return null;

  const currentThinkingLabel = currentParts.thinkingLevel ?? DEFAULT_THINKING_CHOICE;
  const thinkingChoice = await ctx.ui.select(
    `为 "${tierName}" 档位选择思考级别（当前：${currentThinkingLabel}）`,
    THINKING_CHOICES.map((choice) => String(choice)),
  );
  if (!thinkingChoice) return null;

  const thinkingLevel = fromThinkingChoice(thinkingChoice);
  const result = formatModelSpecWithThinking(selectedModel, thinkingLevel);
  if (result === current) return null;

  ctx.ui.notify(`"${tierName}" 档位：${result}`, "info");
  return { ...tiers, [tierName]: result };
}
