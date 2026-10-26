/**
 * pi-dynamic-workflows 的用户级设置。
 *
 * 与 Pi 自身的 settings.json 分开存储，让扩展偏好不依赖
 * 宿主内部配置形态而保持稳定。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_AGENT_RETRIES, MAX_CONCURRENCY } from "../runtime/config.js";
import { WORKFLOW_HOME_RELATIVE_DIR, WORKFLOW_SETTINGS_FILE_NAME, workflowHomeDir, workflowProjectPaths } from "./paths.js";

export interface WorkflowSettings {
  defaultAgentTimeoutMs?: number | null;
  /**
   * 应用于未传自身 `tokenBudget` 的运行的默认硬性 token 预算。
   * null 明确表示“无预算”（可用于在项目覆盖中取消全局预算），
   * 省略同样表示无预算。
   */
  defaultTokenBudget?: number | null;
  /** 每次运行的默认最大并发 agent 数量（不超过运行时上限）。 */
  defaultConcurrency?: number;
  /** 可恢复 agent 失败后的默认重试次数。 */
  defaultAgentRetries?: number;
  /** 底部任务面板显示模式："compact"（默认，每次运行一行） | "detailed"。 */
  progressPanelMode?: "compact" | "detailed";
  /** 详细进度模式中每个阶段显示的最大 agent 数量（默认 8）。 */
  progressPanelMaxAgents?: number;
  /**
   * 把每个工作流子 agent 对话记录为真实 pi 会话文件，
   * 放在标准会话目录（~/.pi/agent/sessions/<encoded-cwd>/）下，
   * 按项目 cwd 键控。默认 false：子 agent 会话留在内存中，
   * 仅嵌入运行 JSON 的紧凑历史存活。
   */
  persistAgentSessions?: boolean;
  /**
   * 投递后台运行结果时，JSON 转储截断前的字符上限（默认 400）。
   * 字符串结果与 `verdict`/`report`/`summary`/`synthesis` 字段绝不截断。
   */
  deliveredResultMaxChars?: number;
  /**
   * 在工作流子 agent 会话中额外禁止的工具名，叠加在常开的
   * `workflow`/`workflow_control` 默认值之上。用于阻止你安装的
   * 其他递归编排工具，让子 agent 无法借它们扇出。
   */
  excludeSubagentTools?: string[];
  /**
   * 注入共享子 agent 资源加载器的额外技能目录。
   * 与 `skills:` agent frontmatter 允许列表组合，给某个 agentType
   * 对应的技能。
   */
  subagentSkillPaths?: string[];
  /**
   * 注入共享子 agent 资源加载器的额外扩展包（npm: 或路径）。
   * 子代理专属的扩展集合，与宿主会话的扩展隔离；
   * 仅在子代理会话中加载（类似 subagentSkillPaths 的技能隔离）。
   *
   * 递归编排扩展（pi-dynamic-workflows / workflow / pi-subagents）会被
   * 直接丢弃——见 RECURSIVE_SUBAGENT_EXTENSION_NAMES。
   */
  subagentExtensionPaths?: string[];
  /**
   * 未打标签的 agent（无 `model`、无 `tier`）是否继承主会话当前主模型。
   *
   * 默认 false——保持历史路由（有 model-tiers 配置时走隐式 medium 档，
   * 否则用 settings 默认），老用户行为不变。
   *
   * 开启后：未打标签的 agent 取**运行开始时刻**的会话主模型（中途
   * /model 切换只影响之后的运行）。显式 `model`/`tier`/agentType 模型/
   * 阶段模型都不受影响。继承到的模型不可用时**降级到 settings 默认并
   * 在运行日志里留痕**，而不是抛错——该 agent 从未点名要它，与隐式
   * medium 档的不对称处理一致（见 resolveAgentModelSpec）。
   */
  inheritMainModel?: boolean;
}

export interface WorkflowSettingsStore {
  load(): WorkflowSettings;
  save(settings: WorkflowSettings): void;
}

export interface WorkflowSettingsOptions {
  /** 显式设置路径，主要用于测试与迁移。 */
  settingsPath?: string;
  /** 项目 cwd，其项目级设置覆盖全局设置。 */
  cwd?: string;
  /** 显式项目设置路径，主要用于测试。 */
  projectSettingsPath?: string;
  /** 显式仓内本地设置路径，主要用于测试。 */
  projectLocalSettingsPath?: string;
  /** saveWorkflowSettings 配合 cwd 时的保存目的地。默认：全局。 */
  scope?: "global" | "project";
}

/** 用户级工作流设置文件。默认 ~/.pi/workflows/settings.json；PI_CODING_AGENT_DIR 非空时改到该配置目录下的 workflows/settings.json。 */
export function getWorkflowSettingsPath(): string {
  return join(workflowHomeDir(), WORKFLOW_SETTINGS_FILE_NAME);
}

/** 此项目可选的 workflow 设置覆盖文件路径。 */
export function getWorkflowProjectSettingsPath(cwd: string): string {
  return workflowProjectPaths(cwd).settingsPath;
}

/**
 * 仓内本地工作流设置文件（`<cwd>/.pi/workflows/settings.json`）的路径。
 * 让仓库或它的工具链随项目一起携带工作流默认值，就像仓内本地
 * `.pi/workflows/saved/` 携带已保存工作流那样。
 */
export function getProjectLocalWorkflowSettingsPath(cwd: string): string {
  return resolve(cwd, WORKFLOW_HOME_RELATIVE_DIR, WORKFLOW_SETTINGS_FILE_NAME);
}

/**
 * 从磁盘加载设置。缺失/损坏/无效的文件解析为 {}。
 *
 * 提供 cwd 时优先级从低到高（后者胜出）：全局用户设置 → 仓内本地文件
 * （`<cwd>/.pi/workflows/settings.json`）→ 工作流主目录下 `projects/<key>/`
 * 下的项目覆盖。这样仓库能随项目携带默认值，而用户自己的项目覆盖仍然胜出。
 */
/** 同 turn 内同一路径不重复整文件读。 */
let settingsTurnCache: Map<string, WorkflowSettings> | null = null;
/** @internal 测试：读盘次数。 */
export let __settingsDiskReadCount = 0;

export function beginSettingsTurnCache(): void {
  settingsTurnCache = new Map();
}

export function endSettingsTurnCache(): void {
  settingsTurnCache = null;
}

export function withSettingsTurnCache<T>(fn: () => T): T {
  beginSettingsTurnCache();
  try {
    return fn();
  } finally {
    endSettingsTurnCache();
  }
}

export function loadWorkflowSettings(settingsPathOrOptions?: string | WorkflowSettingsOptions): WorkflowSettings {
  const options = normalizeOptions(settingsPathOrOptions);
  const globalSettings = readSettings(options.settingsPath ?? getWorkflowSettingsPath());
  const projectLocalPath =
    options.projectLocalSettingsPath ?? (options.cwd ? getProjectLocalWorkflowSettingsPath(options.cwd) : undefined);
  const projectPath =
    options.projectSettingsPath ?? (options.cwd ? getWorkflowProjectSettingsPath(options.cwd) : undefined);
  return {
    ...globalSettings,
    ...(projectLocalPath ? readSettings(projectLocalPath) : {}),
    ...(projectPath ? readSettings(projectPath) : {}),
  };
}

/** 把已知设置合并进用户设置文件。 */
export function saveWorkflowSettings(
  settings: WorkflowSettings,
  settingsPathOrOptions?: string | WorkflowSettingsOptions,
): void {
  const options = normalizeOptions(settingsPathOrOptions);
  const projectPath =
    options.projectSettingsPath ?? (options.cwd ? getWorkflowProjectSettingsPath(options.cwd) : undefined);
  const path =
    options.scope === "project" && projectPath ? projectPath : (options.settingsPath ?? getWorkflowSettingsPath());
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const existing = readObject(path);
  writeFileSync(path, `${JSON.stringify({ ...existing, ...normalizeSettings(settings) }, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
  settingsTurnCache?.delete(path);
}

/** 保存全局偏好，并同步更新现有项目覆盖（若有）。 */
export function saveWorkflowSettingsForCwd(settings: WorkflowSettings, cwd: string): void {
  saveWorkflowSettings(settings);
  const projectPath = getWorkflowProjectSettingsPath(cwd);
  if (existsSync(projectPath)) {
    saveWorkflowSettings(settings, { projectSettingsPath: projectPath, scope: "project" });
  }
}

function normalizeOptions(settingsPathOrOptions?: string | WorkflowSettingsOptions): WorkflowSettingsOptions {
  return typeof settingsPathOrOptions === "string"
    ? { settingsPath: settingsPathOrOptions }
    : (settingsPathOrOptions ?? {});
}

function readSettings(path: string): WorkflowSettings {
  if (settingsTurnCache?.has(path)) return settingsTurnCache.get(path)!;
  __settingsDiskReadCount += 1;
  let result: WorkflowSettings = {};
  if (existsSync(path)) {
    try {
      result = normalizeSettings(JSON.parse(readFileSync(path, "utf-8")));
    } catch {
      result = {};
    }
  }
  settingsTurnCache?.set(path, result);
  return result;
}

function normalizeSettings(value: unknown): WorkflowSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const settings: WorkflowSettings = {};
  if (raw.defaultAgentTimeoutMs === null) {
    settings.defaultAgentTimeoutMs = null;
  } else if (
    typeof raw.defaultAgentTimeoutMs === "number" &&
    Number.isFinite(raw.defaultAgentTimeoutMs) &&
    raw.defaultAgentTimeoutMs > 0
  ) {
    settings.defaultAgentTimeoutMs = raw.defaultAgentTimeoutMs;
  }
  if (raw.defaultTokenBudget === null) {
    settings.defaultTokenBudget = null;
  } else {
    const defaultTokenBudget = normalizeInteger(raw.defaultTokenBudget, 1, Number.MAX_SAFE_INTEGER);
    if (defaultTokenBudget !== undefined) settings.defaultTokenBudget = defaultTokenBudget;
  }
  const defaultConcurrency = normalizeInteger(raw.defaultConcurrency, 1, MAX_CONCURRENCY);
  if (defaultConcurrency !== undefined) settings.defaultConcurrency = defaultConcurrency;
  const defaultAgentRetries = normalizeInteger(raw.defaultAgentRetries, 0, MAX_AGENT_RETRIES);
  if (defaultAgentRetries !== undefined) settings.defaultAgentRetries = defaultAgentRetries;
  if (raw.progressPanelMode === "compact" || raw.progressPanelMode === "detailed") {
    settings.progressPanelMode = raw.progressPanelMode;
  }
  if (
    typeof raw.progressPanelMaxAgents === "number" &&
    Number.isFinite(raw.progressPanelMaxAgents) &&
    raw.progressPanelMaxAgents >= 1
  ) {
    settings.progressPanelMaxAgents = Math.min(1000, Math.floor(raw.progressPanelMaxAgents));
  }
  if (typeof raw.inheritMainModel === "boolean") {
    settings.inheritMainModel = raw.inheritMainModel;
  }
  if (typeof raw.persistAgentSessions === "boolean") {
    settings.persistAgentSessions = raw.persistAgentSessions;
  }
  const deliveredResultMaxChars = normalizeInteger(raw.deliveredResultMaxChars, 1, 1_000_000);
  if (deliveredResultMaxChars !== undefined) settings.deliveredResultMaxChars = deliveredResultMaxChars;
  if (Array.isArray(raw.excludeSubagentTools)) {
    const names = raw.excludeSubagentTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    if (names.length) settings.excludeSubagentTools = names;
  }
  if (Array.isArray(raw.subagentSkillPaths)) {
    const paths = raw.subagentSkillPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (paths.length) settings.subagentSkillPaths = paths;
  }
  if (Array.isArray(raw.subagentExtensionPaths)) {
    const paths = raw.subagentExtensionPaths.filter(
      (p): p is string =>
        typeof p === "string" && p.trim().length > 0 && !isRecursiveOrchestrationExtension(p),
    );
    if (paths.length) settings.subagentExtensionPaths = paths;
  }
  return settings;
}

/**
 * 会在子代理里再造一层编排的扩展名。`excludeSubagentTools` 只能拦工具名，
 * 而这些扩展可以换注册名、或用命令/flag 暴露扇出，所以按“包身份”在设置层
 * 直接拒绝注入。
 */
const RECURSIVE_SUBAGENT_EXTENSION_NAMES = new Set([
  "pi-dynamic-workflows",
  "workflow",
  "pi-subagents",
]);

/**
 * 判断一个 `subagentExtensionPaths` 条目是不是递归编排扩展。
 *
 * 身份识别刻意做得比“取 basename”宽：先剥掉 `npm:` 前缀，再按路径分隔符
 * 扫**每一段**。只取 basename 会漏掉两种常见形态——编排扩展常是某个目录
 * 包的根（`.../pi-dynamic-workflows`，命中段而非 basename），以及 scoped
 * 包（`@scope/pi-subagents`，命中第二段而非拼起来的全名）。宽匹配在拒绝
 * 方向是安全的；代价是路径里恰好有 `workflow` 这类目录名时会被一并丢弃。
 */
function isRecursiveOrchestrationExtension(entry: string): boolean {
  const spec = entry.trim().replace(/^npm:/i, "");
  return spec.split(/[\\/]+/).some((segment) => RECURSIVE_SUBAGENT_EXTENSION_NAMES.has(segment));
}

function normalizeInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return undefined;
  return Math.min(max, Math.floor(value));
}

function readObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
