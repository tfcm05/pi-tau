# `src/workflow/patterns/` — 内置工作流模式

内置模式（`deep-research`、`plan`）的共享注册表与脚本生成器：唯一把「模式名 + 调用方 args」解析为可运行脚本（必要时附带执行上下文，如 web 工具）的地方。`/deep-research` 斜杠命令与 `workflow` 工具的 `name` 输入都经此解析，路径永不漂移，每个模式只写一次生成脚本。

## 文件分工

| 路径 | 行数 | 职责 |
|---|---|---|
| `builtin.ts` | 90 | `BUILTIN_WORKFLOWS` 稳定注册表（name/description/resolve）+ `resolveWorkflowInvocation`：先查项目/用户 saved 工作流（项目 > 用户），再回退内置模式——任一层级 saved 都优先于同名内置 |
| `research/` | 337 合计 | deep-research 脚本生成 + 真实联网工具（web_search/web_fetch）；有跨模块消费者，保留 `index.ts` |
| `plan/` | 47 | plan 模式的 dispatch 执行脚本生成器（仅 `index.ts`） |

本目录无汇总 `index.ts`，外部直达具体文件。

## 名称解析流程

```text
name + args
  │
  ▼
resolveWorkflowInvocation(name, args, { storage, cwd })
  ├─ storage.load(name) 命中？── 项目/用户 saved 工作流优先 ──→ { script }
  └─ findBuiltinWorkflow(name)
       ├─ "deep-research"：校验 args.question 非空
       │    → { script: generateDeepResearchWorkflow(),
       │        tools: [...createCodingTools(cwd), ...createWebTools()],
       │        toolset: "web-research" }   // 运行时凭标签重解析工具环境
       └─ "plan"：→ { script: generatePlanWorkflow() }
                  // tasks 校验推迟到脚本执行时（缺失即抛）
```

## 对外接口与依赖

- `builtin.ts` 导出 `BUILTIN_WORKFLOWS`/`BUILTIN_WORKFLOW_NAMES`/`findBuiltinWorkflow`/`resolveWorkflowInvocation` 及 `BuiltinWorkflowDescriptor`/`BuiltinWorkflowInvocation` 类型；消费者：`commands/tools/workflow.ts`、`commands/slash/builtin.ts`、`plan/session/turn.ts`（均不经 `src/index.ts`）。
- 两个生成器与 web 工具经 `src/index.ts` 公开：`generateDeepResearchWorkflow`、`generatePlanWorkflow`、`createWebSearchTool`/`createWebFetchTool`/`createWebTools`。
- → `@earendil-works/pi-coding-agent`（`createCodingTools`/`defineTool`）、`../../infra/persistence/saved.js`（saved 工作流存储）；不依赖 workflow 执行器本身——产出的是脚本字符串与工具，由调用方交给 `manager`/`runWorkflow` 执行。
- 注意分层：`/plan` 的规划会话在顶层 [`../../plan/`](../../plan/README.md)；本目录 `plan/` 只是它的**执行层脚本生成器**，顶层桶不跨桶代转。
