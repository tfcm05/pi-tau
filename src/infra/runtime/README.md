# `src/infra/runtime/` — 运行时基础设施

一次工作流运行所需的纯内存/单文件设施：配置常量、错误分类、快照与用量的
数据形状、运行级共享存储、日志器、渲染文本净化。除 `logger.ts`（经
`../persistence/paths.js` 算日志目录）外不碰 persistence；不依赖任何顶层目录。

## 文件分工

| 文件 | 职责 |
|---|---|
| `config.ts` | 配置常量单源：`MAX_AGENTS_PER_RUN`/`DEFAULT_AGENT_TIMEOUT_MS`/`RUN_DRAIN_TIMEOUT_MS`/`MAX_CONCURRENCY`/`MAX_AGENT_RETRIES`/`MAX_TIMEOUT_MS`（2³¹-1，宿主 setTimeout 的 32 位上界）/退避基数与上限/`MODEL_TIERS_FILE`/`AGENTS_DIR` |
| `errors.ts` | `WorkflowError` + `WorkflowErrorCode` 失败码表；`classifyProviderLimit`（从自由文本识别提供商配额/限流并提取 resetHint）；`isAbortError`/`isTimeoutError`/`wrapError`；`WorkflowCheckpointSuspensionError`（checkpoint 挂起的控制信号） |
| `snapshot.ts` | `WorkflowSnapshot`/`WorkflowAgentSnapshot` 只读投影；`createWorkflowSnapshot`/`recomputeWorkflowSnapshot`（计数重算）；`emptyFleetSummary`（识别「全员空产出」）。`WorkflowSnapshotSeed` 刻意不 import `workflow/types.ts`，避免 infra 倒挂业务桶 |
| `agent-usage.ts` | `AgentUsage`/`RunTokenUsage`（运行级用量形状的**单源**，落盘直传）；`estimated` 标记随合计传播，估算永不冒充测量值；`createAgentCallUsageTracker` 跟踪跨重试的暂估/已提交用量，新 attempt 关闭旧 attempt |
| `agent-history.ts` | `AgentHistoryEntry` 数据形状：由 `agents/` 生产，被快照与落盘共同消费，故住本层 |
| `checkpoint.ts` | `WorkflowCheckpoint` 形状 + `CHECKPOINT_CAPABILITIES` 必填表（读取侧词汇单源）；`checkpointIsAwaitingResponse` 等三谓词接受 `undefined`；`requireResumableCheckpoint` 收下存在性 + id 一致性两级校验 |
| `shared-store.ts` | 运行级内存键值存储：每键**事件日志**实现窗口化回滚（`trackPut`/`commitDelta`/`discardDelta`/`applyDelta`），读写均深拷贝；`deltaKey` 须为运行唯一的 `${runId}:${callIndex}`；`createAgentStoreTools` 产出 `store_put`/`store_get` 工具 |
| `logger.ts` | `createWorkflowLogger`：内存条目 + 追加式 `<runId>.log`。**追加游标** `nextUnpersisted` 绝不因写入失败推进，下次成功补齐缺失条目；resume 后新 logger 只追加、不重写上次执行的内容 |
| `sanitize.ts` | `sanitizeRenderText`/`hasControlCharacters`：剥 ANSI/OSC、C0/C1 控制与 Unicode 格式字符（含 bidi）；只用于展示/日志边界，diff 源码行刻意保留 ANSI |

## 对外接口

经 `src/index.ts` 导出：`config.ts` 的七个常量（`MAX_TIMEOUT_MS` 与退避两常量除外）、
`snapshot.ts` 全部公共函数与类型、`errors.ts` 的 `WorkflowError`/`WorkflowErrorCode`/
`isAbortError`/`isTimeoutError`/`isWorkflowError`/`wrapError`/`WorkflowCheckpointSuspensionError`、
`createWorkflowLogger`、`SharedStore`。`checkpoint.ts`/`agent-usage.ts`/
`agent-history.ts`/`sanitize.ts` 不经 `src/index.ts` 直达（前两者由 `agents/agent/`
与 `workflow/` 的桶转口）。

被谁依赖：全部上层——`workflow/`（执行器）、`manager/`（快照/检查点/错误）、
`agents/`（用量/历史/净化）、`commands/`、`ui/`（快照类型与净化）。

## 用量与快照的流向

```text
agent 尝试 ──reportProgress──▶ createAgentCallUsageTracker ──onUpdate──▶ WorkflowAgentSnapshot.tokenUsage
     │  (终态 commitWithFallback：无提供商上报则字符启发式 + estimated 标记)
     ▼
sumAgentUsage ──▶ RunTokenUsage（形状单源）──▶ snapshot.tokenUsage ──直传──▶ persistence 落盘
```
