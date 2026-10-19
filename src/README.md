# `src/` 模块总览

本扩展按职责拆成若干小部分。每个目录下另有 `README.md`，说明该部分怎么分层、对外提供哪些接口。

## 模块关系

```text
pi-extension.ts                 扩展入口（注册工具、命令，处理会话开始/结束）
        │
        ▼
┌───────────────┐
│   commands/   │  斜杠命令 / workflow 工具
└───────┬───────┘
        │
        ├──────────────────┐
        ▼                  ▼
┌───────────────┐  ┌───────────────┐
│   manager/    │  │      ui/      │
│ 运行生命周期   │  │ 面板·导航·投递 │
└───────┬───────┘  └───────────────┘
        │
        ▼
┌───────────────┐
│   workflow/   │  脚本解析 + vm 沙箱
└───────┬───────┘
        │
        ▼
┌───────────────┐
│    agents/    │  子代理；只由 workflow 构造
└───────┬───────┘
        │
        ▼
┌───────────────┐
│    infra/     │  runtime / persistence / models
└───────────────┘

旁路：
  plan/        /plan 规划（编写 + 批准；分发走 WorkflowManager）。依赖 manager 与 workflow/patterns；兄弟模块不依赖它。
  policy/      可证明分发（Capsule + TaskPolicy gate）。由 workflow/plan 在 agent() 路径调用。

主干：commands → manager → workflow → agents → infra。
manager 不 import agents。new WorkflowAgent 只在 workflow/run.ts。
workflow/contract/ 与 workflow/patterns/ 是 workflow 的子目录，不是顶层桶。
```

`workflow` 编排并构造 agent，`agents` 不依赖 `workflow`。

## 各目录职责

| 目录 | 职责 | 层次 |
| --- | --- | --- |
| [`infra/`](./infra/README.md) | runtime / persistence / models | 共用基础设施 |
| [`workflow/`](./workflow/README.md) | 脚本解析、单次运行执行器；子目录 `contract/`（能力契约）、`patterns/`（内置模式） | 编排/执行器 |
| [`manager/`](./manager/README.md) | 多次运行的生命周期：启动/暂停/恢复/事件 | 运行管理 |
| [`agents/`](./agents/README.md) | 拉起子代理、结构化输出、agentType、worktree | 执行单元 |
| [`plan/`](./plan/README.md) | `/plan` 规划（编写 + 批准） | 旁路（依赖 manager 与 patterns） |
| [`policy/`](./policy/README.md) | 可证明分发：Capsule、密封 TaskPolicy、fail-closed gate | 由 workflow/plan 调用 |
| [`commands/`](./commands/README.md) | 斜杠命令、workflow 工具、扩展重载交接 | 入口 |
| [`ui/`](./ui/README.md) | 进度面板、导航器、后台结果投递 | 界面 |

## 包级对外入口

| 入口 | 说明 |
| --- | --- |
| `src/index.ts` | 库 API 汇总导出（脚本、扩展、测试可 `import`） |
| `src/pi-extension.ts` | Pi 扩展工厂（默认导出 `extension(pi)`） |

没出现在 `index.ts` 里的文件视为**内部实现**，各目录 README 会单独标明。

## `index.ts` 约定

只在「多文件桶 + 有跨模块消费者」时保留目录级 `index.ts`。  
当前保留：`src/index.ts`、`agents/agent/`、`workflow/`、`manager/`、`ui/display/`、`ui/navigator/`、`plan/`、`patterns/research/`。  
其余直达具体文件。
