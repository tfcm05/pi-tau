# `src/agents/agent/` — 子代理执行本体

## 职责

`WorkflowAgent` 的实现：把一次 `run(prompt, options)` 落成一个 pi 子会话——模型规格
解析与隐式路由、结构化输出契约、工具/技能过滤、历史压缩与用量上报。生产环境中
`runWorkflow` 每次运行新建一个实例，故实例级缓存（tier 配置快照、共享资源加载器、
命名 thread 会话）的生命周期都按「一个实例 ≈ 一次运行」设计。

## 文件分工

| 文件 | 职责 |
|---|---|
| `runner.ts` | `WorkflowAgent` 主体：`run`/`runTurn`、会话创建（内存 / `persistAgentSessions` 落盘 / 命名 thread）、模型解析与降级、进程级唯一 `agentId`、按 turn 事件收集消息 |
| `resource-loader.ts` | `SharedResourceLoaderCache`：按 (agentDir, cwd, contextMode) 共享的子代理 `DefaultResourceLoader`（LRU 上限 8）；`focused` 用 `noContextFiles` + 空 APPEND；`legacy` 保持原先加载 |
| `model.ts` | 「agent 该用哪个模型」的策略：`resolveAgentModelSpec`（显式 `model` > `tier` > `inheritMainModel` 继承主模型 > 默认 `"medium"` 档）、`implicitModelRoute`（与解析同一判定，供降级日志归因）、`warnTierUnconfiguredOnce`/`warnPersistSecretsOnce`（每进程一次）。`ModelRegistry` 构建与清单投影在 `infra/models/registry.ts`，不在此 |
| `host-sdk.ts` | `installHostCreateAgentSession`：把宿主 Pi SDK 的 `createAgentSession` / `SessionManager` / `SettingsManager` / `DefaultResourceLoader` 注入子会话创建路径 |
| `structured.ts` | 结构化输出：终止型 `structured_output` 工具（`terminate: true`）、`resolveStructuredOutput`（最多 `maxSchemaRetries` 次修复重提示 → 受 schema 校验的散文提取 → 不可恢复 `SCHEMA_NONCOMPLIANCE`）、`throwIfProviderLimit`（用量/配额）、`throwIfAssistantError`（任意终止型提供商错误，可恢复 `AGENT_EXECUTION_ERROR`，避免被折叠成 schema/空输出） |
| `history.ts` | `compactAgentHistory`：消息 → 紧凑条目（text/toolCall/toolResult/error），默认预算 40 条 / 单条 2000 字符 / 总量 20000；`write` 保留正文、`edit` 保留路径与 diff |
| `usage.ts` | 用量：`usageFromStats`、流式估算（字符数 / 4，标 `estimated`）、turn 基线差值 `subtractSessionUsageStats`、进度合成 `usageFromSessionProgress`；`LIVE_USAGE_EMIT_INTERVAL_MS = 250` |
| `tools.ts` | 工具/技能/上下文：`subagentExcludedTools`、`FilteredSkillsLoader`（含 `[]` 零技能）、`FocusedContextLoader`、`resolveAgentSkills` / `resolveAgentContextMode` |
| `types.ts` | `WorkflowAgentOptions` / `AgentRunOptions` / `AgentRunResult`（`schema` 泛型决定返回类型：有 schema 为 `Static<T>`，否则为 `string`） |
| `index.ts` | 汇总导出（有跨模块消费者） |

## 对外接口

- **包级**（`src/index.ts` 再导出）：`WorkflowAgent`、三个主类型、`compactAgentHistory`、
  `AgentHistoryEntry`/`Kind`/`Role`、`createStructuredOutputTool`（+ Capture/Options 类型）、
  `listAvailableModelSpecs`/`listAvailableModels`（实为 `infra/models/registry.ts` 的转发）
- **目录级**（`index.ts`，跨模块但非包级）：`resolveAgentModelSpec`、`resolveStructuredOutput`、
  `extractValidated`、`lastAssistantError`、`throwIfProviderLimit`、`throwIfAssistantError`、`usageFromStats`、
  `subagentExcludedTools`、`DEFAULT_EXCLUDED_SUBAGENT_TOOLS`、`runtimeOf`
- **内部**：`implicitModelRoute`/`ImplicitModelRoute`（例外：`workflow/agent-call/impl.ts`
  直接 import 该类型，绕过 `index.ts`）、`FilteredSkillsLoader`、用量估算与警告辅助

消费者：`workflow/run.ts`（构造 + `run()`）、`workflow/types.ts`（类型）、
`manager/`（`WorkflowAgent` 注入与类型）、`ui/`（仅 `AgentUsage` 类型）。
本目录只依赖 `infra/` 与 pi SDK。

## `run()` 关键流程

```text
run(prompt, opts)
  │ 同名 thread 并发守卫（SCRIPT_VALIDATION_ERROR）
  ▼
runTurn
  1. 工具  createCodingTools(runCwd) → applyToolPolicy(allow/deny)
           → + systemTools（不受过滤）→ + structured_output（schema 时，
           在策略过滤之后追加，允许列表再严也剥不掉它）
  2. 模型  resolveAgentModelSpec → preSpawnModel 策略 → resolveModelSpecWithThinking
           显式 model/tier 解析失败 → MODEL_NOT_FOUND（不可恢复）
           隐式路由（medium 档 / inheritMainModel）失败 → onModelFallback
           降级会话默认（每实例至多一次，source 指明是哪条路由）
  3. 会话  createAgentSession：按 contextMode 取共享 ResourceLoader（focused
           挡住 AGENTS/APPEND）；skillNames（含 `[]`）包 FilteredSkillsLoader；
           excludeTools 拒绝递归编排工具；persistAgentSessions 时落盘
  4. 执行  session.prompt；事件流驱动 onHistory / onUsageProgress（250ms 节流）
  5. 结果  throwIfAssistantError(turnMessages) → schema ? resolveStructuredOutput(本轮 messages)
           : finalAssistantText（最后一个 toolResult 之后的助手文本；
           空 → AGENT_EMPTY_OUTPUT，可恢复）
  6. finally  onUsage（dispose 前读精确用量）→ session.dispose()
```
