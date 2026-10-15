# `src/workflow/` — 工作流执行器

独立于 `infra/` 的编排/执行层：解析脚本（`parseWorkflowScript`）、在 worker 线程的 vm 沙箱里跑一次运行（`runWorkflow`），并保证 journal 可确定性重放。多次运行的生命周期管理在同级 [`../manager/`](../manager/README.md)。

与 [`../agents/`](../agents/README.md) 目录同层，但依赖上 `workflow → agents`（单向，agents 不依赖 workflow）。`contract/` 与 `patterns/` 是本目录的子目录，不是顶层桶。

## 文件分工

| 文件 | 行数 | 职责 |
|---|---|---|
| `run.ts` | 863 | `runWorkflow()` 本体：装配运行时实现、经契约派生 RPC 白名单、拉起沙箱 worker 并分发 RPC；`parallel`/`pipeline`、嵌套 `workflow()`、`checkpoint` 留在原地（直接编排 budget/state/journal/扇出） |
| `agent-call.ts` | 121 | `agent()` 调用点入口：调用级 `timeoutMs` 同步校验、命名线程串行簿记、`inFlight` 跟踪；主干交给 `agent-call/impl.ts` |
| `agent-call/impl.ts` | 525 | `agent()` 实现体，三段同层闭包：`prepareCall`（校验/门禁/恢复键）→ `replayFromJournal`（最长未变更前缀回放）→ `runLiveCall`（限流器→worktree→重试→用量→journal）。值层依赖 `agents/`，不能脱离 SDK 单测 |
| `quality.ts` | 239 | 六个内置质量 helper（verify / judgePanel / loopUntilDry / completenessCheck / retry / gate）；经 `QualityHelperContext`（5 项）反向取运行时能力，不碰 agents/SDK，可用假 agent 单测 |
| `parse.ts` | 173 | acorn 解析脚本、剥离并校验 `export const meta`（必须首语句、纯字面量）；`DETERMINISM_BLOCKLIST` 快检 + `DETERMINISM_PRELUDE` 运行时加固 |
| `script-worker.ts` | 沙箱 worker 端：vm context（`Object.create(null)` 全局 + 1000ms 同步超时）内建桩——await 型 RPC、void 型 log、本地组合子、SAB 同步预算查询；回报实测注入面喂 `diagnoseAlignment` |
| `error-wire.ts` | 宿主↔worker 错误载荷的线格式单源：`SerializedWorkerError` 形状 + 两端各一对序列化/还原（宿主侧重建成 `WorkflowError`/`WorkflowCheckpointSuspensionError` 实例供分类；worker 侧只还原带附加字段的裸 Error，vm 里的脚本拿不到宿主的类） |
| `sync-protocol.ts` | 宿主↔worker 同步 RPC 通道（`budget.spent/remaining`）的字段布局与编解码单源；Infinity 走显式哨兵 |
| `value.ts` | 322 | 值层工具：限流器、调用/检查点 sha256 哈希、无损 JSON 克隆、并发/重试/超时归一化、退避、`withTimeout` |
| `types.ts` | 379 | 公开类型：`WorkflowMeta`/`WorkflowRunOptions`/`WorkflowRunResult`/`AgentOptions`/`JournalEntry`/`SharedRuntime` 等 |
| `events.ts` | 209 | `WorkflowManager` 事件词汇表唯一来源：名字、载荷、订阅分组（`satisfies` 锁死），并对 `WorkflowManager` 做声明合并按键收窄 emit/on/off |
| `signal.ts` | 210 | DW 进程内 `waitForSignal` 总线（按 runId）；**不是** Pi `waitForEvent`；slash/`workflow_control` signal 投递；仅 running/paused，未知 id 不建 bus |
| `process-sandbox.ts` | — | P2 编排沙箱**骨架**：`DW_ORCHESTRATOR_SANDBOX` 解析、subprocess env 剥离探针、docker 能力探测；非 worker **fail-closed**（拒静默降级）。**不是**全量进程/容器编排（P2.1） |
| `sandbox-limits.ts` | — | worker/vm 资源上限（和 process-sandbox 各管各的：本文件管 heap/超时，不声称 OS 隔离） |
| `scopes.ts` | 25 | `fanoutScope`/`workflowNestingScope` 两个 AsyncLocalStorage 单例：必须共享同一实例，扇出级取消才能跨 `run.ts` 与 `agent-call/impl.ts` 生效 |
| `index.ts` | 44 | 执行器对外汇总（有跨模块消费者） |
| `contract/` | 1153 合计 | 能力契约（唯一真源）、运行时绑定组装与漂移诊断、参考文档生成 |
| `patterns/` | 474 合计 | 内置工作流模式：research（含 web 取证工具）与 plan，加 `builtin.ts` 注册表 |

## 脚本生命周期

```text
脚本源码
  │  parseWorkflowScript：DETERMINISM_BLOCKLIST 快检 → acorn 剥出 meta → body
  ▼
runWorkflow：组装 runtimeImplementations（agent/parallel/…/checkpoint/budget）
  │  WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings 校验实现齐备；
  │  RPC 白名单 = 契约 rpcDispatchNames（transport 声明派生，不手抄）
  ▼
Worker(script-worker.ts)：DETERMINISM_PRELUDE + async IIFE 投入 vm context
  │  Object.create(null) 全局 + 1000ms 同步超时；无 fs/env/require/网络
  │  Date.now / Math.random / new Date() 被 prelude 改为抛错（重放确定性）
  ▼
脚本可见全局分三类：
  ├─ RPC 桩：agent/phase/checkpoint/waitForSignal/workflow/verify/judgePanel/completenessCheck/log
  ├─ 本地组合子：parallel/pipeline/retry/gate/loopUntilDry（函数不能跨线程）
  └─ budget.spent/remaining：SharedArrayBuffer + Atomics 同步 RPC（保同步语义）
  ▼
agent() → prepareCall（词法 callIndex、sha256 callHash、deltaKey=`${runId}:${callIndex}`；有 capsule 时经 `../policy` prepareAgentPolicyGate fail-closed）
       → replayFromJournal：prefix 在 callIndex < firstMiss 时重放；replay-completed 在编辑之前、且没被更早的缺口挡住时重放
       → runLiveCall：限流器 → worktree → 重试(0..3+退避) → 用量提交 → onAgentJournal
  ▼
resume：缺省 prefix，首个未命中（firstMiss）后全部实时。replay-completed 只在编辑（firstEdit）处截断，同一次 parallel()/pipeline() 窗口里已完成的兄弟仍可跨过没跑完的缺口
```

## P2 编排沙箱骨架（`process-sandbox.ts`）

默认编排仍是 `worker_threads` + vm（见 `script-worker.ts` / `sandbox-limits.ts`）。
环境变量 `DW_ORCHESTRATOR_SANDBOX`（`worker`｜`subprocess`｜`container`，别名 `process`/`fork`、`docker`）
在 `runWorkflow` 拉起 Worker **之前**经 `assertOrchestratorSandboxMode` 断言：

| 请求 | 行为 |
| --- | --- |
| `worker`（默认） | 通过；目前只有这条真正接上了 |
| `subprocess` | 先跑真实 env 剥离探针，再 **抛错**（未接线；拒静默当 worker） |
| `container` | docker 不可用 → 抛错；可用仍抛「not wired」（不隐式拉镜像、不降级） |

**诚实上限：** SharedArrayBuffer 同步预算通道不能跨 `child_process` 共享，故全量编排进
subprocess/container 属 **P2.1**。本骨架只证明「能探测，并且拒绝假安全感」，**不**声称 OS 进程/
容器隔离已经交付。

## 对外接口与依赖

- `index.ts` 导出 `runWorkflow`/`parseWorkflowScript`/`DETERMINISM_PRELUDE`/`DETERMINISM_BLOCKLIST`、`value.ts` 工具集与全部公开类型；`src/index.ts` 只再导出 `parseWorkflowScript`/`runWorkflow` 与类型——其余符号（含 `events.ts` 分组、`ScriptWorkerData`）供内部跨模块直达。
- → `infra/runtime`、`infra/persistence`、`infra/models`、`agents/`（`WorkflowAgent`、registry、worktree）
- ← `manager/`（`runWorkflow`/事件词汇表/类型）、`commands/`（工具与斜杠命令）、`ui/`（事件分组、`WorkflowRunResult`）、`plan/`（`patterns/builtin`）
- 嵌套 `workflow()` 由 `resolveNestedWorkflowScript` 决定脚本：已保存名命中用该脚本；含换行或 `export const meta` 的正文原样执行；其余抛出，不查 `patterns/builtin.ts`。

## 反向接缝

三处接口把「碰运行时状态」的出口收敛：`AgentCallerContext`（20 项）在 `agent-call.ts` 与 `agent-call/impl.ts` 各解构一次（同一 ctx 对象、同一批名字），`QualityHelperContext`（5 项）同理——闭包共享同一 ctx，被调逻辑无需 `ctx.` 前缀，`quality.ts` 能用假 agent 单测正是这个形状的收益。运行快照投影类型 `WorkflowSnapshotSeed` 住在 `infra/runtime/snapshot.ts`：`WorkflowMeta` 结构上满足它，infra 不必反向依赖本目录。
