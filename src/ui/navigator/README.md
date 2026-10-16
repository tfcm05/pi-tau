# `src/ui/navigator/` — `/workflows` 交互导航器

交互式 TUI 浮层：浏览运行 / 阶段 / 代理详情，并对运行做暂停、停止、重启、
保存、重命名、删除等操作。只读 `manager/` 与持久化状态，操作经 manager 的
公开生命周期方法执行。

## 文件分工

| 文件 | 职责 |
|---|---|
| `model.ts` | 数据层 `NavigatorModel`：从 `WorkflowManager`/持久化读取运行列表与详情；`withRenderFrame()` 把模型重建合并进渲染帧，帧内共享持久化读取；`shortModel` |
| `state.ts` | 状态机 `NavigatorState`：视图栈（列表/详情/确认框）、选中项、滚动偏移；有效确认框不被无关事件冲掉 |
| `open.ts` | TUI 外壳 `openWorkflowNavigator`：浮层生命周期、按键循环、事件订阅（`agentHistory` 按 125ms 尾随合并重绘）；`T` 时间轴、`f` DW Fork-from-journal；saved `/name` 命令的注册端口由 commands 侧注入 |
| `keys.ts` | 按键映射：`keyToAction` 纯函数（按键 id → `NavAction`） |
| `input.ts` | 文本输入清洗 `safeInputText`：剥控制序列、保留普通粘贴文本 |
| `identity.ts` | 导航条目身份辅助（列表重排后选中项不漂移） |
| `render.ts` | 渲染主调度 + 对外再导出 `renderNavigator` |
| `render-frame.ts` | 双栏框线渲染（Phases \| agents） |
| `render-views.ts` | 各视图的行渲染 |
| `render-text.ts` | 详情文本渲染（Markdown / diff / code / history） |
| `render-cache.ts` | 渲染缓存与浮层边框常量 |
| `types.ts` | 共享类型（`ViewKind` 等） |
| `studio.ts` | P1 Studio：时间轴投影；红条只认 HMAC 校验通过的 `policy.denied` sidecar；logs 前缀 → claim |
| `fail-target.ts` | 失败重跑锚点解析 + 短摘要格式化 |
| `force-live-confirm.ts` | 共享 forceLive 确认+resume（timeline `r` / 失败 `R`） |
| `file-pager.ts` | 只读打开 `.log` / `.policy.jsonl` / 密封 `policies/<taskKey>.json`（`O_NOFOLLOW`；尾部 256 KiB） |
| `visibility-annotate.ts` | hostGate / maxCost 短标格式化 |
| `index.ts` | 汇总导出（有跨模块消费者） |

## 层次

```text
open.ts（TUI 外壳：按键循环 + 事件订阅）
   │  keyToAction（keys.ts）        safeInputText（input.ts）
   ▼
state.ts（NavigatorState 状态机）── model.ts（NavigatorModel 数据层）
   │                                      │ 只读
   ▼                                      ▼
render.ts ──▶ render-frame / render-views / render-text（+ render-cache）
   │
   ▼ 共享
ui/display（ThemeLike、token 格式化）
```

## Studio 时间轴与 Fork-from-journal

- 运行详情按 `T` 进入 **Studio 时间轴**（denied + logs + agents）。已校验红条 = sidecar 且 `verify === ok`；伪造/未签名主 logs、坏 HMAC → claim（警告色），不点亮权威红条。
- HMAC 密钥与 runs 同权，防本机无钥篡改，**不是**跨信任边界证明。
- 按 `T`：打开 Studio 时间轴；若有失败 agent 行，光标与滚动落到该行。
- 按 `f`：**DW Fork-from-journal** = `resumeFromRunId` + `prefix`（须宿主确认框，无则取消；再走 scriptRev confirm）。明确 **不是** Pi `ctx.fork` / 会话 fork。
- 时间轴 `r` 重跑成功后打开 `w` 面板（不自动删）；无宿主确认框则取消、不重跑。
- 失败 run 按 **`R`**（或 slash `/workflows rerun-failed`）：从失败步 forceLive（与时间轴 `r` 同确认流）；小写 `r` = 重启新 run。已中止（aborted）不能 `R`。
- **`H`**：仅 `paused` 且 checkpoint 为 waiting/resuming 时清除未结算人工闸（须 `ui.confirm`，无则 fail-closed）；成功后保持 paused，请重新 attach 或自行 resume。≠ `R`/`r`。

## 删除、列表标注与 worktree 清理

- 按 `d`：确认后 **删除当前 run**（走 `manager.deleteRun`，含伴生文件）。
- 列表：有预算时显示已花/预算/剩余；有 `planRef` 时标 `plan id[@rev]`；failed/aborted 显示失败短摘要。**不**在列表堆 hostGate/maxCost。
- 按 `w`：**Worktree 清理面板**——列出该 run 相关树；默认全保留（无一预勾选）；仅能从日志或持久化清单（`worktrees[]`）对上本 run 的树可删；Space 勾选；Enter/d 须宿主 `ui.confirm` 二次确认（缺确认框则取消、不删）；Esc 退出（不删）。**`m`** 把勾选且可并的 `pi/wf/…` 分支 merge --no-ff 进当前检出（须干净工作区与确认；冲突自动 abort；成功不自动清树）。

## hostGate / maxCost 可见性与只读旁证

- 时间轴 / agents / detail：新跑若设了 `hostGate` / `maxCost`，落盘可选摘要并短标；旧 run 无字段则不标。不改 hostGate 执行语义与 `callHash`。
- 摘要是命令截断（约 60 字素），**可能含命令行密钥**；与 `.log` 同级；共享截图请谨慎。本波不做脱敏。
- 按 **`l`** / **`o`**：只读 pager 打开 `.log` / `.policy.jsonl`（密封：`RUN_ID` + basename + realpath 前缀 + `O_NOFOLLOW`）；大文件只看尾部；pager 内不删、不重跑、不清树。`o` **不是** HMAC 校验。
- 按 **`y`**：只读打开密封 `policies/<taskKey>.json`（与 `o` 的拒绝审计 jsonl 不同；标题标「密封 TaskPolicy」）。MVP：时间轴 DENIED 行的 taskKey，或最近一条 denied；无 taskKey 则 notify。

## 对外接口

经 `index.ts` 导出并由 `src/index.ts` 再导出：`openWorkflowNavigator`、
`NavigatorModel`、`NavigatorState`、`renderNavigator`、`keyToAction`；
类型 `NavAction`、`ViewKind`、`NavigatorOptions`。

## 依赖方向

- → `ui/display`（`ThemeLike` / token 格式化）、`manager/`（运行数据与生命周期操作）、
  `infra/persistence/saved`（saved 工作流列表）、`infra/runtime`（快照类型）
- ← `ui/panel.ts`、`commands/slash/workflows.ts`（`/workflows` 无参数时打开）、
  `src/index.ts`
