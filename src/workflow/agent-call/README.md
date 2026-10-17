# `src/workflow/agent-call/` — `agent()` 调用点实现

工作流脚本里 `agent()` 这一个调用点的完整实现：从参数校验到 journal 回放到真实子代理执行。入口在上一级 [`../agent-call.ts`](../agent-call.ts)（线程合法性校验与 `inFlight` 簿记），本目录的 `impl.ts` 是按阶段分成的三段同层闭包加 4 行编排。

不持有任何运行时状态：`runWorkflow` 的 20 项局部/参数经 `AgentCallerContext` 注入，入口与实现体在各自首行解构成同名局部（同一个 ctx 对象），因此被移走的逻辑无需加 `ctx.` 前缀。与 `run.ts` 只有 `import type`（编译期擦除），无运行时循环依赖。

## 文件分工

| 文件 | 行数 | 职责 |
|---|---|---|
| `impl.ts` | 525 | `createAgentImpl(ctx)`：`agent()` 实现体——`prepareCall` → `replayFromJournal` → `runLiveCall` 三段闭包加 4 行编排；`PreparedCall` 是两路共享的静态准备结果（仅 `displayModel` 可变，由 `onModelResolved` 写回） |

## 一次调用的三段流水线

```text
prepareCall（同步，无 await）
  throwIfAborted → validateThinkingLevel → resolveAgentType(agentType)
  → 未知/空串/仅空白 agentType → AGENT_TYPE_NOT_FOUND（不静默落到默认工具/模型；省略仍走默认）
  → isolation/cwd 互斥校验 → 捕获 fanoutScope 取消批次
  → ensureAgentCapacity + 预算/阶段子预算软闸门（80% 警告、100% 抛）
  → 模型优先级：显式 model > agentType.model > tier > 阶段模型
  → callIndex = state.callSeq++（词法序，先于限流器，故扇出可复现）
  → callHash = sha256(prompt+model+phase+agentType+schema+agentDefKey+cwd+isolation+skills+contextMode+hostGate+maxCost)
  → deltaKey = `${runId}:${callIndex}`；shared.agentCount++ 同步预留槽位
        │
        ▼
replayFromJournal
  命中条件：!resumeBarrierReached && cached.hash === callHash
           && 结果非空 && journalReplayAllowed（prefix：callIndex < firstMiss；replay-completed：编辑之前且同窗口缺口不挡）
  → 命中：发 onAgentStart/onAgentEnd(replayed)、applyDelta(storeDelta)，不跑 agent；
    默认跳过 hostGate；若该次调用设了 `forceOnReplay: true` 则再跑门，失败 → HOST_GATE_FAILED（fail-closed，不返回缓存）
  → 未命中：没条目是缺口，条目在但不能用是编辑。prefix 从此全部实时；replay-completed 只从编辑处截断
  （命名线程是恢复屏障：thread 调用置 resumeBarrierReached 且从不查/写 journal）
        │
        ▼
runLiveCall（限流器体内）
  worktree 隔离（失败即抛，绝不回退共享检出）→ 重试循环（retries 夹紧 0..3，
  指数退避 ≤2000ms，退避期间保留并发槽位）→ 每次尝试独立 AbortController
  （链接外部 signal 与 runFatalController）→ withTimeout → 空输出判
  AGENT_EMPTY_OUTPUT（可恢复）
  → 成功后若设 hostGate（字符串或 `{ command, timeoutMs?, cwd?, env?, forceOnReplay? }`）：宿主 `/bin/sh -c` 校验（cwd=hostGate.cwd>显式 cwd>worktree>baseCwd；env 覆盖须非敏感键）；失败 → HOST_GATE_FAILED（不重试 agent）
  → commitWithFallback 提交用量
  → 若设 maxCost：对照本调用已提交 cost，超限 → COST_BUDGET_EXHAUSTED（不落 journal）
  → 成功：onAgentJournal({index, runId, hash, result, model, storeDelta})
  → 失败尝试：store.discardDelta 回滚写入，可恢复耗尽返回 null，不可恢复抛出
  → finally：keepWorktree !== false 时保留 worktree 供合并
```

## 对外接口与依赖

- 导出 `createAgentImpl` 与 `AgentCallerContext` 类型；**唯一消费者是 `../agent-call.ts`**（`createAgentCaller` 转交同一 ctx）。不经 `workflow/index.ts` 导出，属内部实现。
- → `agents/`（registry、worktree）、`infra/runtime`（errors、agent-usage、shared-store、config）、`infra/models`（routing、spec）、`../value.ts`、`../scopes.ts`。
- 值层真实依赖 `agents/`（`WorkflowAgentRunner` 经 SDK 拉起子代理），故本层不能脱离 SDK 单测——可单测的质量逻辑在 `../quality.ts`。

## worktree 隔离

- `isolation: "worktree"`：创建失败即抛错（带 `reason`），不会悄悄共用主检出目录。
- `keepWorktree` 默认 `true`（保留在 `.pi/worktrees/` 供合并/检视）；设为 `false` 则在 agent 返回后删除。
