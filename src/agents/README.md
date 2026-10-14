# `src/agents/` — 子代理执行单元

## 职责

把一次 `agent()` 调用落成真实的 pi 子代理会话：模型解析与路由、结构化输出契约、
工具/技能策略、agentType 注册表、git worktree 隔离。被 `workflow/` 调用（`manager/`
仅注入 `WorkflowAgent` 实例）；自身只依赖 `infra/` 与 pi SDK，不反向依赖
workflow/manager/commands/plan/ui（已 grep 验证）。

## 文件分工

| 路径 | 职责 |
|---|---|
| `agent/` | 子代理执行本体：`WorkflowAgent` runner + 模型/结构化输出/历史/用量/工具策略。多文件且有跨模块消费者，保留 `index.ts`，详见 [agent/README.md](./agent/README.md) |
| `registry.ts` | agentType 注册表：扫描 `.pi/agents/*.md`（项目级，相对 cwd）与 `getAgentDir()/agents/*.md`（用户级，遵循 `PI_CODING_AGENT_DIR`）的 Markdown 定义；frontmatter 绑定 `tools`/`disallowedTools`/`skills`/`model`/`thinking`/`user_id`/`isolation`，正文为 `prompt`；同名时项目级优先，冲突确定性静默解决 |
| `worktree.ts` | git worktree 隔离：`createWorktree`/`removeWorktree`。worktree 落在 `<repoRoot>/.pi/worktrees/<slug>-<uuid>`，分支 `pi/wf/<id>`；非 git 仓库或创建失败时回落 `isolated:false` + 稳定 `reason`（空操作，不抛错）；结果**不自动合并** |

单文件能力用 `.ts`；只有需要再分层时才建子目录。

## 对外接口

包级 API（`src/index.ts` 导出）：

- `agent/`：`WorkflowAgent`、`WorkflowAgentOptions`/`AgentRunOptions`/`AgentRunResult`、
  `compactAgentHistory`（+ `AgentHistoryEntry`/`Kind`/`Role`）、
  `createStructuredOutputTool`（+ `StructuredOutputCapture`/`StructuredOutputToolOptions`）、
  `listAvailableModelSpecs`/`listAvailableModels`
- `registry.ts`：`AgentDefinition`/`AgentRegistry` 类型，`loadAgentRegistry`/
  `resolveAgentType`/`applyToolPolicy`/`listAgentTypes`
- `worktree.ts`：`createWorktree`/`removeWorktree`（+ `Worktree`/`WorktreeExecOptions`）

内部实现（不进 `src/index.ts`）：`registry.ts` 的 `parseAgentDefinition`、
`agentDefinitionKey`（并入恢复调用哈希，`.md` 编辑后缓存失效），以及 `agent/` 内的
模型解析/结构化恢复/用量估算等辅助（目录级导出与例外见 agent/README）。

依赖方向：

- ← `workflow/`（`run.ts` 造 `WorkflowAgent`、加载注册表、建/拆 worktree；
  `agent-call/impl.ts` 用 `resolveAgentType`/`agentDefinitionKey`/`createWorktree`）、
  `manager/`（`WorkflowAgent` 类型与注入逃生口）、`ui/`（仅 `AgentUsage` 类型）
- → `infra/runtime`、`infra/models` + pi SDK

## 数据流

```text
workflow 脚本  agent(prompt, opts)
      │
      ▼
registry.ts   resolveAgentType(opts.agentType) → AgentDefinition
              （tools/model/skills/isolation/userId/prompt 真实绑定，非描述性提示）
      │
      ▼
worktree.ts   isolation === "worktree" ? createWorktree() : 共享 cwd
              （失败回落共享 cwd + reason，绝不阻塞扇出）
      │
      ▼
agent/runner.ts  WorkflowAgent.run(prompt, opts)
   model.ts 解析模型 → createAgentSession → session.prompt
   structured.ts 捕获 schema 结果；history.ts / usage.ts 节流上报进度
      │
      ▼
结果回 workflow 层（写 journal / 快照）；worktree 由调用方负责拆除
```
