# `src/infra/` — 共用基础设施

地基层：配置常量、错误分类、快照/用量形状、共享存储、日志、落盘（运行记录 /
journal / 已保存工作流 / 设置）、模型解析与路由。不 import 任何其他顶层目录
（`workflow/`、`agents/`、`manager/`、`commands/`、`ui/`、`plan/`），只依赖 pi SDK
包与 node 内置模块；所有上层单向依赖它。

| 目录 | 职责 | `index.ts` |
|---|---|---|
| [`runtime/`](./runtime/README.md) | 配置常量、错误类型、快照/用量/历史/检查点形状、共享存储、日志、文本净化 | 无（直达文件） |
| [`persistence/`](./persistence/README.md) | 路径布局、原子写原语、运行记录 + journal 侧文件 + 租约、已保存工作流、三档设置 | 无（直达文件） |
| [`models/`](./models/README.md) | pi `ModelRegistry` 适配、模型规格解析、档位、阶段路由、preSpawn 策略 | 无（直达文件） |
| [`net/`](./net/) | 公网 URL / 私网地址判定（`public-url.ts`）；供研究 web 工具与规划 bash 共用 | 无（直达文件） |

## 内部方向

```text
            models/                （tier → registry → spec；另用 runtime/config
             │  │                   与 persistence/paths 拿配置文件路径）
             │  └──────────────┐
             ▼                 ▼
          runtime/  ◀────  persistence/   （run/saved/settings 用 runtime 的
             │                   │         错误码、用量/历史/检查点形状、净化）
             └── logger.ts ──────┘         logger 反向只用 persistence/paths
                                           算日志目录
```

- 三个子目录都**没有**目录级 `index.ts`；对外汇总统一走 [`../index.ts`](../index.ts)。
- 唯一的跨层例外：`persistence/run.ts` 的 `phaseBudgets` 字段以 type-only
  `import("../../workflow/types.js")` 引用 `PhaseBudgetRecord`——类型位次上的
  出边，运行时仍零出边。
- 被谁依赖：`workflow/`、`agents/`、`manager/` 直接消费全部三个子目录；
  `commands/`、`ui/`、`plan/` 消费 persistence 的形状与 runtime 的快照类型。
  上层（执行器、运行管理）见 [`../workflow/`](../workflow/README.md) 与
  [`../manager/`](../manager/README.md)。
