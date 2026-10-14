/**
 * workflow 子代理模型路由的模型档位配置。
 *
 * 档位是一个具名槽位（small/medium/big），恰好容纳一个模型规格
 * 字符串（如 "openai/gpt-4.1-mini" 或 "openai-codex/gpt-5.5:xhigh"）。
 * 当 agent() 调用指定 opts.tier 时，该模型按 Pi CLI 风格解析，
 * 作为子代理的模型/思考级别（除非给出显式 opts.model——它始终
 * 优先，见 agents/agent/runner.ts）。
 *
 * 这补充了 models/routing.ts 的阶段模式路由：阶段路由借脚本 meta
 * 把 workflow 阶段映射到模型，档位则给脚本一个粗粒度、用户可配置
 * 的 small/medium/big 旋钮，独立于任何具体提供商/模型 id。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { listAvailableModels } from "./registry.js";
import { workflowHomeDir, workflowProjectPaths } from "../persistence/paths.js";

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/**
 * 模型档位配置：把档位名（"small"、"medium"、"big" 等）映射到单个
 * 模型规格字符串（如 "gpt-4.1-mini"、"openai/gpt-4.1-mini" 或
 * "openai-codex/gpt-5.5:xhigh"）。
 */
export interface ModelTierConfig {
  tiers: Record<string, string>;
}

/** 加载全局配置、项目覆盖，或测试用路径。 */
export interface ModelTierConfigOptions {
  /** 显式全局/单文件路径，多用于测试。 */
  configPath?: string;
  /** 项目工作目录；该目录的档位覆盖全局。 */
  cwd?: string;
  /** 显式项目档位路径，多用于测试。 */
  projectConfigPath?: string;
}

/**
 * 档位排名所需的模型最小投影。刻意不用 SDK 的完整 `Model` 类型：
 * 档位逻辑只依赖这三个字段，既与 SDK 解耦（此处无
 * `@earendil-works/pi-ai` 导入），又能用纯对象轻松单测。
 * `registry.ts` 的 `listAvailableModels()` 从实时注册表产生这些对象。
 */
export interface RankableModel {
  /** 规范的 “provider/id” 规格字符串。 */
  spec: string;
  /** 每 token 输出价格（若注册表提供）。缺失或 0 = 未知。 */
  costOutput?: number;
  /** 上下文窗口大小（若注册表提供）。 */
  contextWindow?: number;
}

// ---------------------------------------------------------------------------
// 配置路径
// ---------------------------------------------------------------------------

/** 当前工作流主目录下的模型档位文件。未设置 PI_CODING_AGENT_DIR 时即 ~/.pi/workflows/model-tiers.json。 */
export function getModelTierConfigPath(): string {
  return join(workflowHomeDir(), "model-tiers.json");
}

/** 项目级 model-tiers 文件路径（可选）。 */
export function getProjectModelTierConfigPath(cwd: string): string {
  return workflowProjectPaths(cwd).modelTiersPath;
}

// ---------------------------------------------------------------------------
// 能力信号
// ---------------------------------------------------------------------------

/**
 * 识别小型/廉价模型的子串（不区分大小写），仅在价格信号缺失或打平
 * 时用作回退能力提示。
 */
export const SMALL_MODEL_HINTS = ["mini", "flash", "small"] as const;

/**
 * 识别大型/高能力模型的子串（不区分大小写），仅在价格信号缺失或打平
 * 时用作回退能力提示。
 */
export const BIG_MODEL_HINTS = ["pro", "ultra", "large", "plus"] as const;

/**
 * 由模型名得出的回退能力提示：小/廉价名 -1，大/高能力名 +1，否则 0。
 * 若同时命中两组，小型提示胜出——绝不想让带 “mini” 标签的模型排到
 * 中性或明显大型的模型之上。这仅是回退：`rankByCapability` 优先用
 * 注册表价格信号，它对不匹配任何提示的新厂商名（如 “fable”、
 * “mimo”，本会得 0）更稳健。
 */
export function hintScore(spec: string): number {
  const lower = spec.toLowerCase();
  if (SMALL_MODEL_HINTS.some((hint) => lower.includes(hint))) return -1;
  if (BIG_MODEL_HINTS.some((hint) => lower.includes(hint))) return 1;
  return 0;
}

/**
 * 将模型按最弱 → 最强排序。
 *
 * 主要信号是输出价格（价格更高 ≈ 能力更强）：在单个注册表内，
 * 价格追踪厂商能力档位远比模型名子串稳健，对名字不匹配任何
 * 提示的模型同样有效。
 *
 * 价格未知（缺失或 0， `models.json` 条目常见）的模型
 * 不会被当成“最便宜即最弱”，而是按子串提示投影到已知价格区间：
 * 大提示名落区间顶端，小提示名落底部，中性名落中间。
 * 当所有模型都无已知价格时，退化为纯提示排序（此前行为）。
 *
 * 比较是全序（投影成本 → 提示 → contextWindow → 稳定注册表索引），
 * 排序因此可传递且稳定。
 */
export function rankByCapability(models: readonly RankableModel[]): RankableModel[] {
  const knownCosts = models
    .map((m) => m.costOutput)
    .filter((c): c is number => typeof c === "number" && c > 0)
    .sort((a, b) => a - b);
  const hasPriceSignal = knownCosts.length > 0;
  const min = knownCosts[0];
  const max = knownCosts[knownCosts.length - 1];
  const median = knownCosts[Math.floor(knownCosts.length / 2)];

  // 把每个模型投影到价格轴上。仅当全局都没有价格信号（所有模型
  // 均未定价）时才为 undefined——此时排序回退到下方的提示比较。
  const costKey = (m: RankableModel): number | undefined => {
    if (typeof m.costOutput === "number" && m.costOutput > 0) return m.costOutput;
    if (!hasPriceSignal) return undefined;
    const hint = hintScore(m.spec);
    return hint > 0 ? max : hint < 0 ? min : median;
  };

  return models
    .map((m, index) => ({ m, index, cost: costKey(m), hint: hintScore(m.spec), ctx: m.contextWindow ?? 0 }))
    .sort((a, b) => {
      if (a.cost !== undefined && b.cost !== undefined && a.cost !== b.cost) return a.cost - b.cost;
      if (a.hint !== b.hint) return a.hint - b.hint;
      if (a.ctx !== b.ctx) return a.ctx - b.ctx;
      return a.index - b.index;
    })
    .map((entry) => entry.m);
}

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

/**
 * 构建默认档位配置。可用模型注册表已知时，把模型摊开到各档位，
 * 使 small/medium/big 路由开箱即用，注册表为空或不可用时，回退到
 * 当前 Pi 模型，让全新安装也能拿到可用的档位值。
 *
 * 模型先经 `rankByCapability` 按最弱 → 最强排序（价格优先，名字
 * 子串提示作回退），再从这一排序池按排除法分配——每个模型至多用
 * 于一个档位——故不同档位绝不会塌缩到同一模型，更弱的模型也绝不
 * 可能排到更强之上（无倒置）：
 *
 *   - big    = 最强模型（排序末位）
 *   - small  = 最弱模型（排序首位）
 *   - medium = 排名居中的模型
 *
 * 不同的可用模型不足 3 个时，通过为更高档位复用*最强*可用模型
 * 优雅降级：
 *
 *   - 2 个模型：small = 较弱，medium = big = 较强
 *   - 1 / 0 个模型：small = medium = big = 该模型（或当前模型 / "" 回退）
 *
 * `availableModels` 可注入，便于测试及已持有注册表的调用方，
 * 省略时从实时注册表读取。
 */
export function buildDefaultTierConfig(
  currentModelSpec?: string,
  availableModels?: readonly RankableModel[],
): ModelTierConfig {
  const models = availableModels ?? listAvailableModels();
  const ranked = rankByCapability(models).map((m) => m.spec);

  if (ranked.length >= 3) {
    const small = ranked[0];
    const big = ranked[ranked.length - 1];
    const medium = ranked[Math.floor(ranked.length / 2)];
    return { tiers: { small, medium, big } };
  }
  if (ranked.length === 2) {
    const [weaker, stronger] = ranked;
    return { tiers: { small: weaker, medium: stronger, big: stronger } };
  }
  const fallback = ranked[0] ?? currentModelSpec ?? "";
  return {
    tiers: {
      small: fallback,
      medium: fallback,
      big: fallback,
    },
  };
}

/**
 * 代理请求 `opts.tier` 而 model-tiers.json 未配置时的一次性提示——
 * 该状态下档位静默回退到会话模型（见 agents/agent/runner.ts 的
 * `resolveAgentModelSpec`），极易被忽略。此提示暴露回退行为以及
 * 用户配置后*将*得到的映射，并复用 `buildDefaultTierConfig` 的排序，
 * 让提示可操作。纯字符串函数，由调用方决定如何输出。
 */
export function formatTierFallbackNotice(
  mainModel: string | undefined,
  availableModels: readonly RankableModel[],
): string {
  const fallback = mainModel ?? "会话默认模型";
  const suggested = buildDefaultTierConfig(mainModel, availableModels);
  const mapping = sortedTierNames(suggested)
    .map((tier) => `${tier}=${suggested.tiers[tier] || "?"}`)
    .join("  ");
  return (
    `[workflow] 代理请求了 opts.tier，但未配置 model-tiers.json，档位当前回退到 ${fallback}。` +
    `运行 /workflows-models 可进行配置` +
    (mapping ? `，建议映射（来自你的可用模型）：${mapping}` : "。")
  );
}

// ---------------------------------------------------------------------------
// 加载 / 保存
// ---------------------------------------------------------------------------

/**
 * `value` 为可用档位图时返回真：至少一项的普通（非数组）对象，键值
 * 均为非空字符串。任何其他形态（数组、`{}` 或映射为 `""` 的档位）都
 * 视作缺失，而非真值但损坏的配置——否则 resolveTierModel 会把这些
 * 条目静默解析为 `undefined`/`""`，而调用方的“未配置 model-tiers.json”
 * 警告只在配置恰为 null 时触发。
 */
function isValidTiersMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([key, val]) => key.trim().length > 0 && typeof val === "string" && val.trim().length > 0);
}

function readTierConfig(path: string): ModelTierConfig | null {
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (!isValidTiersMap((parsed as { tiers?: unknown }).tiers)) return null;
    return parsed as ModelTierConfig;
  } catch {
    return null;
  }
}

function normalizeLoadOptions(configPathOrOptions?: string | ModelTierConfigOptions): ModelTierConfigOptions {
  return typeof configPathOrOptions === "string" ? { configPath: configPathOrOptions } : (configPathOrOptions ?? {});
}

/**
 * 从磁盘加载档位。缺失或损坏返回 null，由调用方用默认值。
 * 传入路径（或仅 `{ configPath }`）只读该文件。传入 `{ cwd }` 时项目文件覆盖全局，项目键优先；无项目文件则只用全局。
 */
export function loadModelTierConfig(configPathOrOptions?: string | ModelTierConfigOptions): ModelTierConfig | null {
  const options = normalizeLoadOptions(configPathOrOptions);
  const globalPath = options.configPath ?? getModelTierConfigPath();
  const global = readTierConfig(globalPath);
  const overlayRequested = options.cwd !== undefined || options.projectConfigPath !== undefined;
  if (!overlayRequested) return global;

  const projectPath =
    options.projectConfigPath ?? (options.cwd ? getProjectModelTierConfigPath(options.cwd) : undefined);
  if (!projectPath) return global;
  const project = readTierConfig(projectPath);
  if (!project) return global;
  if (!global) return project;
  const merged = { tiers: { ...global.tiers, ...project.tiers } };
  return isValidTiersMap(merged.tiers) ? merged : null;
}

/**
 * 将模型档位配置保存到磁盘，必要时创建父目录。
 *
 * 用与加载器相同的 isValidTiersMap 拒绝退化的 `tiers`（如模型注册表
 * 为空时 buildDefaultTierConfig 产出的全空字符串）——否则写入侧可能
 * 产生 loadModelTierConfig 下次读取即拒绝的形状，使“已保存”的配置
 * 被静默丢弃。
 */
export function saveModelTierConfig(config: ModelTierConfig, configPath?: string): void {
  if (!isValidTiersMap(config?.tiers)) {
    throw new Error(
      "拒绝保存退化的模型档位配置：tiers 必须是从档位名到非空模型规格字符串的非空映射。",
    );
  }
  const path = configPath ?? getModelTierConfigPath();
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path, JSON.stringify(config, null, 2), "utf-8");
}

// ---------------------------------------------------------------------------
// 解析 / 辅助函数
// ---------------------------------------------------------------------------

/**
 * 将档位名解析为其配置的模型规格，档位未配置时返回 undefined。
 */
export function resolveTierModel(tier: string, config: ModelTierConfig): string | undefined {
  return config.tiers[tier];
}

/** 返回排序后的全部档位名：small < medium < big，其后按字母序。 */
export function sortedTierNames(config: ModelTierConfig): string[] {
  const names = Object.keys(config.tiers);
  const rank: Record<string, number> = { small: 0, medium: 1, big: 2 };
  return names.sort((a, b) => (rank[a] ?? 99) - (rank[b] ?? 99) || a.localeCompare(b));
}
