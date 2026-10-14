# `src/infra/models/` — 模型解析与路由

「某个子代理该用哪个模型」的全部词汇与机制：pi `ModelRegistry` 适配、
`provider/modelId[:thinking]` 规格解析、small/medium/big 档位、阶段路由、
spawn 前的宿主策略钩子。解析是确定性的——同一个说明每次以完全相同的
方式成功或失败，绝不静默替换为会话默认。

## 文件分工

| 文件 | 职责 |
|---|---|
| `registry.ts` | pi SDK 适配层：进程级回退注册表（异步构建 `ModelRuntime`，同步调用方先看到 `[]`）、`runtimeOf`（取门面背后的私有 `runtime` 字段，pi 内部约定由测试钉住）、`listAvailableModels`——SDK `Model` → `RankableModel` 投影的**唯一位置** |
| `spec.ts` | 规格解析（pi CLI `resolveCliModel` 的手工移植）：`resolveModelSpecWithThinking`（精确引用 → 模糊模式 → 斜杠提供商推断 → 未鉴权推断的回退 → 自定义 id 兜底）、`canonicalModelSpec`（`provider/id`）、`splitModelSpecThinking`、`THINKING_LEVELS`/`validateThinkingLevel` |
| `tier.ts` | 档位配置：`loadModelTierConfig`（`{cwd}` 时项目档覆盖全局，按键合并）、`buildDefaultTierConfig`（`rankByCapability` 价格优先、名字提示回退，按排除法摊到 small/medium/big，不足 3 个时向强侧复用）、`resolveTierModel`、`formatTierFallbackNotice`。刻意不 import pi SDK，只认 `RankableModel` |
| `routing.ts` | 阶段路由：`parseModelRoutingFromMeta`（`meta.phases[].model` + `meta.model`）、`resolveModelForPhase`（按 routes 顺序，正则分支不区分大小写，精确分支区分大小写——拒绝模糊子串误路由；无命中回落 `defaultModel`） |
| `pre-spawn.ts` | spawn 前宿主策略：`setPreSpawnModelResolver`/`getPreSpawnModelResolver`（`globalThis` Symbol 槽位，src/dist 多份拷贝共享）、`classifyModelSource`、`applyPreSpawnModel`——reject 与意外抛错绝不回退会话模型，分别以 `MODEL_SPAWN_REJECTED`/`AGENT_EXECUTION_ERROR` 抛出 |

## 内部方向

`tier.ts → registry.ts → spec.ts`；`registry.ts` 只 `import type` tier 的
`RankableModel`，运行时不成环。另：`tier.ts` 用 `workflowHomeDir()` 算全局档位路径
（默认 `~/.pi/workflows/model-tiers.json`）；`spec.ts`/`pre-spawn.ts`
用 `runtime/errors.ts` 的失败码。

## 解析优先级

agent 级解析住在 `agents/agent/model.ts:resolveAgentModelSpec`（workflow 层已把
agentType 模型与阶段模型折叠进 `options.model`），本目录提供它用的机制：

```text
options.model（显式；含 agentType/phase 折叠值）
   └─ 缺 → options.tier ──loadModelTierConfig──▶ 档位条目（未配置则回落主模型并一次性告警）
              └─ 缺 → inheritMainModel 开启且有主模型 → 继承（不可用则降级 + 日志留痕）
                         └─ 否 → 有配置 → "medium" 档
                                    └─ 无 → undefined（createAgentSession 用会话默认）
```

解析出的规格字符串再经 `spec.ts:resolveModelSpecWithThinking` 落成具体
`Model`；落不成即 `MODEL_NOT_FOUND`，绝不静默替换。spawn 前最后过一道
`pre-spawn.ts` 的宿主策略（若注册）。

## 对外接口

经 `src/index.ts` 导出：`routing.ts` 全部（`ModelRoute`/`ModelRoutingConfig`/
`parseModelRoutingFromMeta`/`resolveModelForPhase`）、`spec.ts` 的
`canonicalModelSpec`/`formatModelSpecWithThinking`/`isThinkingLevel`/
`resolveModelSpecWithThinking`/`splitModelSpecThinking`/`THINKING_LEVELS` 及类型、
`tier.ts` 的加载/保存/解析/排序全组、`pre-spawn.ts` 的 resolver 存取与类型。
`registry.ts` 不经 `src/index.ts` 直达（`listAvailableModels`/
`listAvailableModelSpecs` 由 `agents/agent/` 桶转口）。

被谁依赖：`agents/agent/`（runner/model——解析与 spawn 策略的唯一消费者）、
`workflow/`（`routing.ts` 阶段路由、`validateThinkingLevel`）、`agents/registry.ts`
（`isThinkingLevel`）、`commands/slash/models.ts`（`/workflows-models` 配置界面）。
