# `src/ui/delivery/` — 后台结果投递

后台运行的结果按会话路由投递回**发起**会话：宿主会话捕获、pending 标记 +
ACK + 重试、生命周期事件广播。后台是 workflow 的默认执行方式，本目录是
「结果最终回到对话里」的唯一通道。

## 文件分工

| 文件 | 职责 |
|---|---|
| `core.ts` | 投递核心：`WORKFLOW_LIFECYCLE_EVENT` 事件词汇（`started`/`resumed`/`paused`/`completed`/`failed`/`stopped`）、endpoint 注册表、pending 标记与路由（`routeBackgroundDelivery`）、每 manager 安装态（WeakMap）、重试取消（`cancelDeliveryRetry`/`cancelSessionDeliveryState`）、`flushSessionDiskPending` |
| `session.ts` | 会话绑定与生命周期：`bindSessionDelivery`/`dropSessionDelivery`/`suspendSessionDelivery`/`resumeSessionDelivery`（会话级）、`suspendResultDelivery`/`resumeResultDelivery`（manager 级，/reload 交接用）、`installResultDelivery` |
| `host-session-capture.ts` | 宿主会话探测与发送通道捕获：`installHostSessionCapture`/`patchAgentSessionCapture`（monkey-patch `AgentSession` 拿到真实 send）、`captureHostSessionSend`（steal 候选）、`probeHostSessionSend`、`sessionFileContainsEntry`（ACK 判定，**增量扫描**：`sessionScanOffsets` 记录每文件已扫偏移，上限 128 条 LRU 逐出） |
| `deliver-text.ts` | 结果文本摘要：`summarizeResult`（默认截 400 字符）、`fmtTokensShort`、落盘路径 |
| `outcome.ts` | 交付口径的计数读取：`result` 与 `snapshot` 谁优先只在这里定 |
| `registries.ts` | endpoint / 捕获态的注册表数据结构 |

无目录级 `index.ts`：消费者直达具体文件，或经 `ui/panel.ts` 再导出。

## 投递链路

```text
manager 事件（complete/failed/stopped）
   │
   ▼
core.ts  routeBackgroundDelivery
   │  resolveDeliverySessionId：运行归属哪个会话
   ▼
host-session-capture.ts  捕获的 send 通道（patch AgentSession 得来）
   │  发送成功？
   ├─▶ 是：写 pending 标记 ──▶ sessionFileContainsEntry 增量扫会话文件
   │        确认 ACK（触发了一轮真实对话）──▶ 摘标记
   └─▶ 否/无通道：pending 落盘 ──▶ 重试 / 下次会话绑定时 flushSessionDiskPending
```

挂起/恢复语义：`suspend*` 只停投递不清绑定（/reload 交接窗口用），
`dropSessionDelivery` 才彻底解除；`turn_end` 事件按 pi 实例去重注册
（多窗口宿主各收各的）。

## 对外接口

经 `ui/panel.ts` 再导出并由 `src/index.ts` 公开：`installResultDelivery`、
`bindSessionDelivery`/`dropSessionDelivery`、`suspendResultDelivery`/
`resumeResultDelivery`/`suspendSessionDelivery`/`resumeSessionDelivery`、
`deliverText`、`WORKFLOW_LIFECYCLE_EVENT`；类型 `WorkflowLifecycleEvent`、
`WorkflowLifecycleKind`。`host-session-capture.ts` 的捕获/探测函数只被
`pi-extension.ts` 与 `core.ts` 使用，属内部实现。

## 依赖方向

- → `manager/`（事件流、`ManagedRun`）、`infra/persistence`（pending 落盘、
  settings）、`infra/runtime/sanitize`（文本净化）、`ui/display`（摘要口径）
- ← `ui/panel.ts`、`src/index.ts`、`pi-extension.ts`
