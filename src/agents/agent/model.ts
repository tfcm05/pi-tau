/**
 * 子代理模型规格解析与档位诊断。
 *
 * `ModelRegistry` 的构建、`runtimeOf` 私有字段适配、可用模型清单投影
 * 已移至 [`../../infra/models/registry.ts`](../../infra/models/registry.ts)：
 * 那是 pi SDK 适配层，`infra/models/tier.ts` 也要用，放在本桶会造成
 * `infra → agents` 倒挂。本文件保留的是「agent 该用哪个模型」的策略。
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
 * 解析子代理所用的具体模型规格，按具体程度降序：
 *   1. options.model —— 显式的按代理模型（也承载 agentType 与
 *      阶段模型，workflow 层会将其折叠进 options.model）。
 *   2. options.tier —— 经 model-tiers 配置解析，档位无已配置
 *      条目时回落到会话主模型。
 *   3. 会话模型（需开启 inheritMainModel）—— 开启该设置时，未打标签的
 *      agent 改为继承运行开始时刻的会话主模型（无需档位配置）。未设置
 *      主模型时，仍走下面的历史路由。继承到的模型不可用时，同样经
 *      onModelFallback 明确降级，而不是抛错。
 *   4. 默认档位 —— 两者均未设置而用户有 model-tiers 配置时，
 *      未指定模型的代理默认落到 "medium" 档，使配置好的档位集真正
 *      影响整个 workflow（而不只限于脚本打了标签的代理）。新装的
 *      medium 即为会话模型，故在用户通过 /workflows-models 自定义
 *      档位之前，这只是一次空操作。
 * 所有情况都不适用时返回 undefined，即采用会话默认值。
 *
 * `loadConfig` 可注入以便测试，默认读全局文件。WorkflowAgent 传 cwd-aware overlay，项目档位优先。
 */
/**
 * 未打标签 agent 的隐式路由。两种都可能**降级**（降级后不再抛错而是
 * 走会话默认），调用方需要知道到底是哪条路由降级了，否则运行日志永远
 * 只会归咎于 medium 档。
 *
 * 定义为函数而非在两个调用点各写一遍条件：条件必须与
 * {@link resolveAgentModelSpec} 里的判定严格一致，否则日志会指着一条
 * 没走过的路由。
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
    // 请求了档位但未配置 → 静默回落到主模型。
    // 交由调用方（一次性）暴露该情况，使空操作可被察觉。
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
 * 得到的映射），使空操作可被察觉。仅作诊断——绝不因此打断一次
 * 运行。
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
 * persistAgentSessions 开启且会话确实落盘时，完整的子代理转录本
 * （可能含密钥等敏感内容）会被写入磁盘。这个隐私代价应当在运行时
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
