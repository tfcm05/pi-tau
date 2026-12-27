/**
 * 子代理模型规格解析与档位诊断。
 *
 * 本文件只放「agent 应当使用哪个模型」的策略。SDK 适配（`ModelRegistry` 的构建、
 * `runtimeOf` 字段适配、可用模型视图）在
 * [`../../infra/models/registry.ts`](../../infra/models/registry.ts)：由于
 * `infra/models/tier.ts` 也要复用这部分，放进本桶会造成 `infra` 依赖 `agents` 的反向依赖。
 */
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { listAvailableModels } from "../../infra/models/registry.js";
import {
  formatTierFallbackNotice,
  loadModelTierConfig,
  type ModelTierConfig,
  resolveTierModel,
} from "../../infra/models/tier.js";

/**
 * 解析子代理实际使用的模型，按具体程度降序：
 *
 *   1. `options.model` —— 逐个代理指定的模型；agentType 与阶段模型由
 *      workflow 层折叠进这里。
 *   2. `options.tier` —— 按 model-tiers 配置解析；档位没有配置项时回落到会话主模型。
 *   3. 会话模型（需开 `inheritMainModel`）—— 未打标签的 agent 继承运行开始时的
 *      会话主模型。没有主模型可继承时走第 4 条。继承到的模型不可用时经
 *      `onModelFallback` 降级，不抛错。
 *   4. 默认档位 —— 前两者都没给、但用户配了 model-tiers 时落到 `medium` 档，
 *      让档位配置对整个 workflow 生效，而不是只对脚本里打了标签的代理。
 *
 * 四条都不适用时返回 `undefined`，由会话默认值提供。
 *
 * `loadConfig` 可注入供测试；默认读全局文件。WorkflowAgent 传 cwd-aware overlay，项目档位优先。
 */
/**
 * 未打标签 agent 的隐式路由。两种都可能降级成会话默认值，调用方需要知道
 * 降级的是哪条，否则日志只会归咎于 medium 档。
 *
 * 判定必须与 {@link resolveAgentModelSpec} 完全一致，所以抽成函数而不是在
 * 两个调用点各写一遍条件。
 */
export type ImplicitModelRoute = "medium-tier" | "inherit-main";

/** 本配置下未打标签 agent 会走哪条隐式路由（与解析逻辑同一判定）。 */
export function implicitModelRoute(
  mainModel: string | undefined,
  routing?: { inheritMainModel?: boolean },
): ImplicitModelRoute {
  // 与 resolveAgentModelSpec 的第三档一致：继承需开启且确实有主模型，
  // 否则该档不适用，落到下面的默认档位。
  return routing?.inheritMainModel && mainModel ? "inherit-main" : "medium-tier";
}
export function resolveAgentModelSpec(
  options: { model?: string; tier?: string },
  mainModel: string | undefined,
  loadConfig: () => ModelTierConfig | null = loadModelTierConfig,
  onTierWithoutConfig?: (tier: string) => void,
  routing?: { inheritMainModel?: boolean },
): string | undefined {
  if (options.model) return options.model;
  if (options.tier) {
    // 请求了档位但配置中没有该档位：回落到主模型，并由调用方告警一次，避免完全静默。
    const config = loadConfig();
    if (!config) onTierWithoutConfig?.(options.tier);
    return (config ? resolveTierModel(options.tier, config) : undefined) ?? mainModel;
  }
  // 未打标签的 agent，且开启继承：直接取会话当前主模型。
  if (routing?.inheritMainModel && mainModel) return mainModel;
  // 未打标签的 agent：存在配置时默认到已配置的 medium 档。
  const config = loadConfig();
  if (config) {
    const medium = resolveTierModel("medium", config);
    if (medium) return medium;
  }
  return undefined;
}

/**
 * 每个进程至多一次：代理请求档位而无 model-tiers.json 时，档位
 * 静默回落到会话模型。此函数一次性暴露该情况（附用户配置后会
 * 得到的映射）。只做诊断告警——绝不因此打断一次运行。
 *
 * 留在 agents 桶而非 tier.ts：它需要 SDK 的 `ModelRegistry` 入参，
 * 而 tier.ts 刻意与 SDK 解耦（只认 `RankableModel`）。
 */
let warnedTierUnconfigured = false;
export function warnTierUnconfiguredOnce(mainModel: string | undefined, registry: ModelRegistry): void {
  if (warnedTierUnconfigured) return;
  warnedTierUnconfigured = true;
  try {
    console.warn(formatTierFallbackNotice(mainModel, listAvailableModels(registry)));
  } catch {
    // 尽力而为的诊断
  }
}

/**
 * persistAgentSessions 开启且会话确实持久化时，完整的子代理转录本
 * （可能含密钥等敏感内容）会被持久化。这个隐私代价应当在运行时
 * 提醒一次，而不只是写在文档里。
 *
 * 本函数保证每个进程只提醒一次。
 */
let warnedPersistSecrets = false;
export function warnPersistSecretsOnce(sessionDir: string): void {
  if (warnedPersistSecrets) return;
  warnedPersistSecrets = true;
  console.warn(
    `[workflow] persistAgentSessions 已开启：完整子代理转录本（可能包含密钥等敏感上下文）正被写入 ${sessionDir} 下的磁盘。如非所愿请禁用 persistAgentSessions。`,
  );
}
