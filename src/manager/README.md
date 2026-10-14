# `src/manager/` — 运行管理

`WorkflowManager` 拥有多次工作流运行的完整生命周期：后台/同步启动、暂停/恢复/停止/删除、
事件流与持久化。单次执行委托给 `workflow/runWorkflow`，本桶负责跨运行的状态所有权：
内存登记、磁盘落盘、跨进程租约、journal 恢复，以及用量限额暂停后的自动恢复调度。

## 文件分工

| 文件 | 职责 |
|---|---|
| `manager.ts` | `WorkflowManager` 主体：生命周期命令、持久化门控（`persistRun`/`schedulePersist`/`writeRunToDisk`）、事件发射（`emitLive`）、`recoverStaleRuns` 启动校正 |
| `execute.ts` | 单次运行的**执行投影**：拉起 `runWorkflow`、agent 事件回调写快照、节流持久化、完成/失败/中止/暂停收尾。只经 `RunExecutionHost` 反向取用 manager 能力；**不经 `index.ts` 导出**，属内部实现 |
| `registry.ts` | 运行的**内存登记**：`runs` Map、当前性判定（`isCurrent`）、终止驱逐 FIFO（`markTerminal`）、执行 promise 表（WeakMap）。无 I/O |
| `persist.ts` | 落盘载荷：`buildPersistedRunState`（完整状态投影，增量推导的输入）、`projectRunScalars` 投影集、`clampSnapshotText`、`IN_MEMORY_TERMINAL_STATUSES`、`DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY=20` |
| `config.ts` | 管理器级旋钮的**单源**：`MANAGER_CONFIG_DEFAULTS`、`resolveManagerConfig`、`applyReloadOptions`（/reload 原地刷新同一对象） |
| `construct.ts` | 造 `ManagedRun` 的**唯一去处**：`buildLiveRun`/`buildResumedRun` 共用 `resolveStartContext`；另含 runId/slug 推导、`seedResumedAgents`、`buildResumeJournal`、`resolveResumeMaxAgents`。纯状态，无 I/O |
| `termination.ts` | 推向终止的纯状态操作：`abortForExternalSignal`/`abortForLifecycleControl`（外部中止优先）、残留 agent 结算 |
| `usage-limit.ts` | 用量限额自动恢复调度器 `UsageLimitScheduler` + 纯函数 `parseResetHintMs`/`computeAutoResumeDelayMs`；只经 manager 公开接口工作 |
| `journal-recovery.ts` | 恢复期的 journal 读取：侧文件条目 + 按计数哨兵判完整度，产出 `partial` 警告文案 |
| `types.ts` | `ManagedRun`/`ExecOptions`/`WorkflowManagerOptions` 等类型 |
| `index.ts` | 对外汇总（有跨模块消费者） |

## 对外接口

经 `manager/index.ts` 导出（`src/index.ts` 再转发）：

- `WorkflowManager`——生命周期：`startInBackground`/`runSync`/`pause`/`resume`/`attachCheckpointResponse`/`stop`/`deleteRun`；
  查询：`getRun`/`listRuns`/`listLiveRuns`/`listAllRuns`/`getSnapshot`/`getPersistence`；
  会话与宿主：`setSessionId`/`adoptLiveRunsToSession`/`setMainModel`/`setModelRegistry`/`reconfigureAfterReload`；
  事件：`started`/`paused`/`resumed`/`complete`/`error`/`stopped`/`deleted`/`log`/`phase`/`agentStart`/`agentEnd`/`tokenUsage` 等。
- 类型：`ManagedRun`、`ExecOptions`、`WorkflowManagerOptions`、`WorkflowResumeOptions`、`WorkflowManagerReloadOptions` 等。
- 持久化辅助：`buildPersistedRunState`、`projectRunScalars`、`clampSnapshotText`、`IN_MEMORY_TERMINAL_STATUSES` 等。

`usage-limit.ts` 由 `src/index.ts` **直接**导出（不过 `manager/index.ts`）：
`UsageLimitScheduler`、`computeAutoResumeDelayMs`、`parseResetHintMs` 及 `SchedulableWorkflowManager`/`UsageLimitSchedulerOptions` 等类型。

被谁依赖：`commands/`（workflow/workflow_control 工具、斜杠命令、reload）、`ui/`（导航器、任务面板、结果投递）、
`plan/`（分发经 `startInBackground`）；`pi-extension.ts` 构造 manager 与 `UsageLimitScheduler`。

## 运行状态机

```text
startInBackground / runSync                     resume()
        │                               （重放 journal 未变更前缀，
        ▼                                其余实时重跑）
   ┌─────────┐  pause() / workflow 检查点 / 用量限额  │
   │ running │ ───────────────────────────▶ ┌────────┐
   └────┬────┘                              │ paused │ ── resume() ──▶ running
        │ execute.ts 收尾                    └───┬────┘
        │                                        │ stop()
        ▼                                        ▼
   completed / failed / aborted  ◀── 终态（IN_MEMORY_TERMINAL_STATUSES，可驱逐）
```

恢复路径：构造时 `recoverStaleRuns()` 把盘上残留的 `"running"`（及带幽灵 agent 的 `"paused"`）
校正为 `"paused"`——绝非 `"failed"`——journal 得以保留。幽灵判定读列表摘要
（`runSummary(p).active`），结算走 `persistence.recoverInterrupted()`：在写互斥下
追加一条结算增量，不重写整条历史。`resume()` 在租约下重读磁盘并
fail-closed 比对，`recoverJournal` 读出侧文件条目并按计数哨兵判定完整度，
`seedResumedAgents` 从盘上 agent 行播种快照。注意：状态名是 `aborted`，事件名是 `stopped`。

## 状态所有权与单源

- `registry.ts` 拥有 `runs` Map 与驱逐队列；磁盘与租约归 `manager.ts` 的 `persistence` 字段。
  `getRun()`/`getSnapshot()` 返回空必须视为「无内存副本」并回退 `listRuns()`；`resume()` 总是从磁盘重载。
- 默认值两个层级各一处：管理器级旋钮在 `config.ts:resolveManagerConfig`（`ManagerConfig` 与
  `WorkflowManagerOptions` 键集由 `SameKeys` 常量双向锁死）；每次运行的装机上下文
  （`maxAgents`/`agentTimeoutMs`/`concurrency`/`agentRetries`/`tokenBudget`/`toolset`/`autoResume`）
  在 `construct.ts:resolveStartContext` 解析一次后**必填冻结**在 `ManagedRun` 上，下游直读、不再
  `??` 第二层——`agentTimeoutMs: null`/`tokenBudget: null` 是显式退出选择，回落会把它吃掉。
- 持久化：`persistRun()` 把完整状态投影交给持久化层，由 record-store 推导增量、
  只写变化的单元格；高频进度（`onAgentJournal`）走
  `schedulePersist()` 的 **`PERSIST_THROTTLE_MS=400` 尾沿节流**；生命周期关键写入直接 `persistRun()`
  并先冲掉待处理计时器。journal 住追加式侧文件 `<runId>.journal.jsonl`，主文件只留
  `journalSidecarCount` 哨兵；侧文件截断/计数不符即 `journalStatus:"partial"`，该运行无可信 resume 点。
- 内存保留：终态运行最多 `maxTerminalRunsInMemory`（默认 20）个，FIFO 驱逐；磁盘侧上限
  `DEFAULT_MAX_TERMINAL_RUNS_ON_DISK=300`（在 `infra/persistence/run.ts`）。
- 执行投影经 `RunExecutionHost` 反向取用 manager 能力（config 传同一引用，/reload 原地生效）；
  被取代执行（resume/delete 后的旧执行）的写盘、租约、发事件一律经 `isCurrent()` 门控为空操作。
- `pause()` 后等待执行结算的宽限为 10s（`_setPausedExecutionSettleTimeoutForTests` 仅供测试）。

## 用量限额自动恢复（usage-limit.ts）

`UsageLimitScheduler` 订阅 manager 事件流：`reason:"usage_limit"` 的暂停武装恢复计时器，延迟由
`computeAutoResumeDelayMs` 算出——`parseResetHintMs` 解析提供商重置提示（绝对时间 / `"1h30m"` 相对量），
解析不出回退 5 分钟；指数退避 `base × 2^(attempts-1)`，±10% 抖动在钳制**之前**，最终钳到 [60s, 6h]。
有界重试：`maxAttempts=5`，越过即冻结哨兵 `maxAttempts+1` 并放弃；结构性拒绝（`resume()` 返回 false）
不消耗尝试，但单独封顶 `maxRefusals=10`。冷启动 `coldStartRearm()` 重装**已计数**的尝试（不 +1，
重启不烧预算）。计数经 `manager.recordAutoResumeAttempts()` 落盘——裸 `persistence.save` 旁路会被
下一次 `writeRunToDisk` 抹掉。

## 依赖

- → `workflow/`（`runWorkflow`/`parseWorkflowScript`/`cloneDurableJsonValue`）、`infra/runtime`、`infra/persistence`。不 import `agents/`；`new WorkflowAgent` 只在 `workflow/run.ts`
- ← `commands/`、`ui/`、`plan/`（`src/index.ts` 经这三者间接使用）
