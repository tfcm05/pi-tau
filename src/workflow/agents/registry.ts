/**
 * 具名 workflow 子代理定义（agentType 注册表）。
 *
 * 脚本可把 agent() 路由到可复用的定义：
 *
 *   agent("audit this dir", { agentType: "security-auditor" })
 *
 * 定义是 Markdown 文件，放 `.pi/agents/*.md`（项目级，相对 cwd）与
 * `~/.pi/agent/agents/*.md`（用户级，即 `getAgentDir() + "agents"`，遵循
 * `PI_CODING_AGENT_DIR` 覆盖），与 pi-coding-agent 自带的代理发现约定一致。
 * frontmatter 绑定工具、模型与正文提示词；名字冲突时项目级优先。agentType 是
 * 工具 + 模型 + 系统提示词的真实绑定，不是一段描述性提示。
 *
 * 已接入：`tools`（允许列表）、`disallowedTools`（拒绝列表）、`model`、`thinking`、
 * `skills`（技能允许列表，`[]` 表示零技能）、`contextMode`（`focused`|`legacy`）、
 * `userId`（以 `user_id` 注入请求体，用于单用户 KVCache/限流隔离）、正文 `prompt`、
 * 以及 `isolation: "worktree"`，后者会调用 `createWorktree()`。
 * 已解析但暂未接入：`mcp`、`background`。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { AGENTS_DIR } from "../infra/runtime/config.js";
import { isThinkingLevel, type ModelThinkingLevel } from "../infra/models/spec.js";
import type { ContextMode } from "./agent/tools.js";

export interface AgentDefinition {
  /** 稳定的标识符，用作 `agentType` 值。 */
  name: string;
  /** 一句话摘要，便于在工具准则中发现该代理。 */
  description?: string;
  /** 子代理可使用的编码工具名允许列表。未定义 = 全部可用。 */
  tools?: string[];
  /** 编码工具名拒绝列表，在允许列表之后应用。 */
  disallowedTools?: string[];
  /**
   * 注入子代理系统提示词的技能名允许列表。
   * 未定义 = 所有已加载技能；`[]` = 零技能。
   * 调用点 `agent({ skills })` 可覆盖本列表。
   */
  skills?: string[];
  /**
   * 子代理上下文模式。`focused`：不加载主会话 AGENTS.md / APPEND_SYSTEM.md；
   * `legacy`：保持原先加载行为。调用点可覆盖；缺省 focused。
   */
  contextMode?: ContextMode;
  /** 该子代理使用的模型规格（`provider/modelId` 或裸 id）。 */
  model?: string;
  /** Pi thinking 档位。目录模型 id 仍在 `model`；这不是 model-id 后缀。 */
  thinking?: ModelThinkingLevel;
  /** 隔离模式。为 "worktree" 时，该类型的代理在 git worktree 中运行。 */
  isolation?: "worktree";
  /**
   * 提供商级用户标识，以 `user_id` 注入该类型子代理的每个请求体
   * （经 Model.samplingParams）。用于 DeepSeek 风格提供商的单用户
   * KVCache 隔离、限流与内容安全范围限定。必须匹配
   * `[a-zA-Z0-9\-_]+`（不超过 512 字符）。
   * 显式的 agent() `userId` 会覆盖此值。
   */
  userId?: string;
  /** Markdown 正文，作为角色指导前置到子代理任务之前。 */
  prompt: string;
  /** 定义来源（项目级优先于用户级）。 */
  source: "project" | "user";
}

export type AgentRegistry = Map<string, AgentDefinition>;

function toStringArray(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  // YAML 列表形式：["read", "grep"]
  if (Array.isArray(value)) {
    const arr = value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
    return arr.length ? arr : undefined;
  }
  // 逗号分隔的字符串形式："read, grep, find" —— 即 pi-coding-agent
  // parseFrontmatter 返回的形式，也是官方子代理示例采用的形式。
  if (typeof value === "string" && value.trim().length > 0) {
    const arr = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return arr.length ? arr : undefined;
  }
  return undefined;
}

function toThinkingLevel(value: unknown): ModelThinkingLevel | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return isThinkingLevel(trimmed) ? trimmed : undefined;
}

function toContextMode(value: unknown): ContextMode | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "focused" || trimmed === "legacy" ? trimmed : undefined;
}

/**
 * 解析 skills 允许列表。与 tools 不同：空数组是合法的「零技能」，
 * 不得折叠成 undefined（undefined = 不过滤）。
 */
function toSkillsAllowlist(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
  }
  if (typeof value === "string") {
    // 空字符串视为零技能；非空时按逗号拆分。
    if (!value.trim()) return [];
    return value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * 解析一个代理定义的 markdown 文件。仅当既无法
 * 从文件名推导出名字、正文也为空时才返回 null。
 */
export function parseAgentDefinition(
  content: string,
  source: "project" | "user",
  fileName: string,
): AgentDefinition | null {
  let parsed: { frontmatter: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter(content);
  } catch {
    // frontmatter 格式错误：将整个文件视为正文，名字取自文件名。
    parsed = { frontmatter: {}, body: content };
  }
  const fm = parsed.frontmatter;
  const fmName = typeof fm.name === "string" ? fm.name.trim() : "";
  const name = fmName || basename(fileName).replace(/\.md$/i, "").trim();
  const prompt = parsed.body.trim();
  if (!name && !prompt) return null;

  return {
    name,
    description: typeof fm.description === "string" ? fm.description.trim() || undefined : undefined,
    tools: toStringArray(fm.tools),
    disallowedTools: toStringArray(fm.disallowedTools),
    skills: toSkillsAllowlist(fm.skills),
    contextMode: toContextMode(fm.contextMode ?? fm.context_mode),
    model: typeof fm.model === "string" ? fm.model.trim() || undefined : undefined,
    userId: typeof fm.user_id === "string" ? fm.user_id.trim() || undefined : undefined,
    thinking: toThinkingLevel(fm.thinking),
    isolation:
      typeof fm.isolation === "string" && fm.isolation.toLowerCase().trim() === "worktree" ? "worktree" : undefined,
    prompt,
    source,
  };
}

function readDefsFromDir(dir: string, source: "project" | "user"): AgentDefinition[] {
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md"));
  } catch {
    return [];
  }
  const defs: AgentDefinition[] = [];
  for (const file of files.sort()) {
    try {
      const def = parseAgentDefinition(readFileSync(join(dir, file), "utf-8"), source, file);
      if (def) defs.push(def);
      else {
        console.warn(`[workflow] agentType 跳过无效定义：${join(dir, file)}（${source}）`);
      }
    } catch (error) {
      // 跳过不可读/无效的文件，绝不让单个坏文件破坏注册表。
      console.warn(
        `[workflow] agentType 加载失败：${join(dir, file)}（${source}）：${error instanceof Error ? error.message : error}`,
      );
    }
  }
  return defs;
}

/**
 * 为一次运行加载代理注册表。依次扫描项目目录、用户目录，
 * 某个名字最先扫到的定义获胜（项目 > 用户，再按文件名顺序），
 * 冲突因此被确定性地静默解决。
 *
 * `opts` 用于覆盖被扫描的目录（供测试使用）。
 */
export function loadAgentRegistry(cwd: string, opts?: { projectDir?: string; userDir?: string }): AgentRegistry {
  const projectDir = opts?.projectDir ?? join(cwd, AGENTS_DIR);
  // 用户级定义位于代理目录下（如 ~/.pi/agent/agents/），与
  // pi-coding-agent 内置的代理发现及官方子代理扩展示例一致，
  // 经 getAgentDir() 读取，同时遵循 PI_CODING_AGENT_DIR 覆盖。
  const userDir = opts?.userDir ?? join(getAgentDir(), "agents");

  const registry: AgentRegistry = new Map();
  for (const def of readDefsFromDir(projectDir, "project")) {
    if (def.name && !registry.has(def.name)) registry.set(def.name, def);
  }
  if (userDir !== projectDir) {
    for (const def of readDefsFromDir(userDir, "user")) {
      if (def.name && !registry.has(def.name)) registry.set(def.name, def);
    }
  }
  return registry;
}

/** 将 agentType 名字解析为其定义；未注册返回 undefined（调用方抛 AGENT_TYPE_NOT_FOUND）。 */
export function resolveAgentType(name: string | undefined, registry: AgentRegistry): AgentDefinition | undefined {
  if (!name) return undefined;
  return registry.get(name);
}

/**
 * 将定义的工具策略应用到工具列表：先按允许列表过滤（若给出），
 * 再剔除拒绝列表中的名字。对任何带 `name` 字段的对象皆通用，
 * 因此无需真实的 ToolDefinition 即可单测。
 */
export function applyToolRule<T extends { name: string }>(tools: T[], allow?: string[], deny?: string[]): T[] {
  let out = tools;
  if (allow?.length) {
    const allowSet = new Set(allow);
    out = out.filter((t) => allowSet.has(t.name));
  }
  if (deny?.length) {
    const denySet = new Set(deny);
    out = out.filter((t) => !denySet.has(t.name));
  }
  return out;
}

/**
 * 按 name 去重，保留首次出现：上游 createCodingTools 与 createReadOnlyTools 都含
 * `read`，两份同名 ToolDefinition 进同一张表时，按名建 Map 的后写会覆盖前者。
 */
export function dedupeToolsByName<T extends { name: string }>(tools: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const tool of tools) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push(tool);
  }
  return out;
}

/**
 * 已解析定义的稳定身份字符串，并入 reattach 时的调用哈希，
 * 使该调用的缓存结果在代理 `.md` 文件被编辑后即失效。
 */
export function agentDefinitionKey(def: AgentDefinition | undefined): string | null {
  if (!def) return null;
  return JSON.stringify({
    tools: def.tools ?? null,
    disallowedTools: def.disallowedTools ?? null,
    skills: def.skills ?? null,
    contextMode: def.contextMode ?? null,
    model: def.model ?? null,
    userId: def.userId ?? null,
    ...(def.thinking !== undefined ? { thinking: def.thinking } : {}),
    isolation: def.isolation ?? null,
    prompt: def.prompt,
  });
}
