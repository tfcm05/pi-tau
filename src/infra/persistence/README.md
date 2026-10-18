# `src/infra/persistence/` — 落盘

工作流状态的文件系统真相：路径布局、原子写原语、运行记录（版本化头 + 事件
日志 + journal 侧文件 + 跨进程租约）、已保存工作流、三档叠加的设置。只依赖
`runtime/` 的错误码与数据形状；不依赖任何顶层目录。下面就是落盘约定。

## 文件分工

| 文件 | 职责 |
|---|---|
| `paths.ts` | 布局单源：默认 `~/.pi/workflows/`；`PI_CODING_AGENT_DIR` 非空时改为 `getAgentDir()/workflows`，文件不搬家。其下按 `workflowProjectKey(cwd)`（slug + sha256 前 12 位）分出 `projects/<key>/{runs,saved,capsules,settings.json,model-tiers.json}`。仓内 `.pi/workflows` 不跟着走 |
| `fs.ts` | 共享 fs 原语（`PersistenceFsLayer` 可注入）：`writeJsonAtomicWithBackup`（tmp `wx` 独占写 + rename + `.bak` 崩溃镜像）、`writeJsonAtomicPreservingPreviousBackup`（`.bak` 存**上一版**）、`writeJsonAtomicWithBackupStrict`、`readJsonWithBackupRecovery`（主文件坏→`.bak`）、`listJsonFilesSafe`/`unlinkIfExistsSafe`（降级为空而非抛错） |
| `record-store.ts` | 版本化运行记录协议：`<runId>.json` 头（路由/状态字段 + agent 摘要 + 已提交字节边界/序号/代数/SHA-256 链尖）+ `<runId>.json.events.jsonl` 增量日志。`save` 推导单元格增量并追加、头 rename 是提交点；`preview` 产出轻量视图（非索引键经 getter 首次访问时再还原）；`loadPreview`/`updateMetadata`/`exportResult`/`recoverInterrupted` 都是不打开事件日志的小操作；写互斥（硬链接认领、死持有者回收）；还原缓存上限 8 条 / 16 MiB |
| `run.ts` | `createRunPersistence`：把 record-store 接到运行目录——save/load/list/delete、`<runId>.lock` 租约（`wx` 创建、pid 存活探测、token 校验释放）、journal 追加/读取入口、`generateRunId`、`RUN_ID_PATTERN` 闸门（每个 runId 消费入口先校验再拼路径）、终态保留上限 300（写互斥下复查终态/待投递/租约） |
| `journal.ts` | `<runId>.journal.jsonl` 侧文件：一行一条已完成 agent() 记录（短键 `v/i/h/r/md/m`），恢复重放的专用通道，与事件日志互不隶属；读侧只认当前版本行、逐行容忍坏尾行、同键后写胜出；`journalRunCoverage` 用计数哨兵判 `partial`/`complete` |
| `agent-settlement.ts` | 孤儿 agent 结算：`settleInterruptedPersistedAgents`/`agentHasNonTerminalStatus`/`INTERRUPTED_AGENT_CAUSE`，record-store 与 manager 共用 |
| `saved.ts` | `createWorkflowStorage`：已保存工作流的两层存储（project > user）、`isSafeSavedWorkflowName` 名称闸门、`savedWorkflowRevision` 内容指纹防竞争、rename 的严格事务（先写目标再删源，失败回滚） |
| `settings.ts` | `loadWorkflowSettings`：三档叠加（后者胜出）；`saveWorkflowSettings`/`saveWorkflowSettingsForCwd`；`normalizeSettings` 逐字段校验（含 `null` 表「显式无预算/无超时」） |

## 关键不变量

- **写入路径**：`save()` → 更新 `updatedAt` 与 `journalStatus` → record-store
  在写互斥下推导增量、截断未提交尾巴、追加带链日志条目、原子换头（提交点）→
  仅终态写入后 `enforceRetention()`（running/paused 的热路径不为保留扫描付费）。
- **崩溃恢复**：头 rename 前崩溃 → 读取方忽略未提交日志尾巴，下一个写者先
  截断再追加；头损坏 → 回退 `.bak`；已提交日志截断/哈希对不上 → 直接失败，不继续，
  绝不静默重放更旧的已付费前缀。
- **journal 顺序**：`appendJournalEntry()` 必须先于记录提交——顺序是崩溃
  安全的全部依据；侧文件缺失/计数不符即 `journalStatus: "partial"`，无可信 resume 点。
- **删除顺序**：`.bak`/`.tmp` → `.log` / `.policy.jsonl` → journal 侧文件 → 事件日志与结果产物
  → `runs/<runId>/`（密封 policies；symlink 只去链接）→ 主文件 → **锁最后**（`deleteRunFiles`）；
  `manager.deleteRun()` 跨整个序列持有自己的租约，探测租约失败即拒绝删除（保持不抛异常约定）。
- **list() 是轻量视图**：列表不还原完整历史——计数/用量读头里的摘要，非索引字段
  （`agents`/`result`/`script` 等）经 getter 首次访问时才还原该条。300ms
  突发缓存 + 目录戳失效 + 5s 对账；文件变更按 `(ino, size, mtime)` 区分。
- **设置三档叠加**（后者胜出）：全局（工作流主目录下的 `settings.json`，默认 `~/.pi/workflows/settings.json`）→ 仓内
  `<cwd>/.pi/workflows/settings.json` → 项目 `projects/<key>/settings.json`。

## 对外接口

经 `src/index.ts` 导出：`createRunPersistence`/`generateRunId` 及 `PersistedRunState`/
`RunPersistence`/`RunLease` 等类型（`RunJournalStatus` 由 `run.ts` 从 `journal.ts` 转口）；`paths.ts` 全部公共函数；`createWorkflowStorage`/
`isSafeSavedWorkflowName`/`assertSafeSavedWorkflowName`/`resolveSavedScriptPath`；
`loadWorkflowSettings`/`saveWorkflowSettings`/`saveWorkflowSettingsForCwd` 与三个
路径函数。`fs.ts`、`journal.ts` 与 `record-store.ts` 的函数面是内部实现
（`journal.ts` 仅 `JOURNAL_RECORD_VERSION` 等被 `manager/` 直达）。

被谁依赖：`manager/`（运行记录、journal 恢复、租约）、`commands/`（saved/settings）、
`ui/`（导航器读运行与 saved、投递读 settings 与 `exportResult`）、`plan/`（paths/saved）。

## 一次 save 的写入路径

```text
appendJournalEntry ──▶ <runId>.journal.jsonl   （重放通道，先落地）
        │
save()  ▼  record-store（写互斥内）
  推导增量 ──▶ 截断未提交尾巴 ──▶ 追加 <runId>.json.events.jsonl（带哈希链）
        │
  <runId>.json.tmp (wx, 0o600) ──rename──▶ <runId>.json（提交点）──尽力──▶ .bak
        │
  终态？──▶ enforceRetention：互斥下复查后最老终态运行先淘汰（上限 300）
delete：.bak/.tmp → .log/.policy.jsonl → .journal.jsonl → .events.jsonl/.result-* → <runId>/ → .json → .lock（锁永远最后放）
```
