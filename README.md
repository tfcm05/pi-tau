把你的一个请求变成一份 JavaScript 编排脚本：把工作扇出到彼此隔离的子代理、把每个任务路由到合适的模型、交叉核验结果、最终返回一份综合答案。中间产物保存在脚本变量里，而不是塞满你的对话上下文。

适合**大型重构、并行任务分发、全库审计、带来源核验的研究**——这些活单靠一个 agent、一个上下文窗口装不下。

## 快速上手

```text
/plan 审计 src/routes/ 下所有路由，找出缺失鉴权检查的路由
```

`/plan` 是工作流的**编写与批准前端**，不是另一套运行时。复杂任务会先澄清（`[PLAN ASK]` / `[PLAN CHOOSE]`）；随后把设计、文件引用和分发草稿落到 `.pi/plans/<planId>/plan.md`，并写出可审脚本 `.pi/plans/<planId>/workflow.js`；进度在待办面板 / `todos.json`（勿提交）。你按 **planId@rev** 批准后（可先改磁盘上的脚本），扩展优先用该脚本 **materialize** 成 saved 工作流 `plan--<planId>`（可带 tokenBudget / costBudget / maxAgents / phases），再交给同一个 `WorkflowManager` 启动——和 `/workflows`、后台 `workflow` 工具走同一条链。运行记录里能看到 `plan id@rev`；失败可用「重跑上一轮」或 `/workflows resume`（journal 重放）。

主会话只允许写规划产物（agentType、saved 脚本、`.pi/plans`）；源码改动由分发后的子代理完成。多轮续跑仍留在规划模式内；`[PLAN COMPLETE]` 结束规划阶段，整段收工用 `[WORKFLOW COMPLETE]`。

进入用 `/plan <任务>`；直接敲 `/plan` 看子命令（`status` / `list` / `show` / `approve` / `unlock` / `exit`）。`unlock` 仅放开**规划主会话**的 bash/写入限制（不传给分发子代理）。正文里出现 plan 不会进入。

**三层：** `/plan` 负责编写与修改；`workflow` 是执行层（批准后单次分发，以及 resume 等运维）；`saved` 是独立按名路径（`/workflows save`、按名斜杠、builtin）。有 UI 时不可经 `workflow` tool 内联 `script` 直跑——先 `/plan` 批准，或先 save 再按名。`/workflows` 只管执行与运维（含 `/workflows run <planId[@rev]>` 重跑已批准的 plan 脚本），新开编排用 `/plan`。`/deep-research` 仍是 builtin 斜杠。

## 工作原理

1. **编排（Orchestrate）**——Pi 用 `agent()`、`parallel()`、`pipeline()` 和 `phase()` 写出一份确定性的 JavaScript 工作流。
2. **扇出（Fan out）**——拉起彼此隔离的子代理并发跑；可以指定不同模型，或用 git worktree 隔离。
3. **验证并返回（Verify and return）**——交叉核验发现，把已完成步骤记进 journal 方便 resume，最后给出综合结果。

编排本身就是普通 JavaScript：

```js
export const meta = {
  name: 'auth_audit',
  description: '找到缺少鉴权检查的路由并验证发现',
  phases: ['Scan', 'Review', { title: 'Verify' }], // string | {title}
}

phase('Scan')
const files = await agent('列出 src/routes/ 下的所有路由文件。', { tier: 'small' })

phase('Review')
const findings = await parallel(
  files.split('\n').filter(Boolean).map((file) =>
    () => agent(`审计 ${file} 是否缺少鉴权检查。`, {
      tier: 'medium',
      isolation: 'worktree',
    }),
  ),
)

phase('Verify')
return await agent(
  '综合并复核这些发现：\n' + findings.join('\n\n'),
  { tier: 'big' },
)
```

## 为什么用它

- **并行编排**——一次脚本最多同时扇出 16 个、全程累计 1000 个子代理。
- **按 agent 路由模型**——用 `small`、`medium` 或 `big` 档位，或指定确切的 provider/model 与思考层级。
- **带日志的恢复（Journaled resume）**——中断后重放已完成的 agent，无需重跑、也无需再花它们的 token（前提是 journal 侧文件完整，即 `journalStatus: complete`）。侧文件写入失败会记进运行日志并标 `journalFragile`，恢复时按 `partial` 重跑缺口。编排器还能用**编辑过的脚本**恢复（`resumeFromRunId`）。缺省 `resumeMode` 是 `prefix`：未改动的 `agent()` 调用从缓存重放，第一个改过、新加或没跑完的调用之后全部重跑。`replay-completed` 多一件事：同一次 `parallel()` / `pipeline()` 里已经做完的调用可以跨过没跑完的缺口；改过的调用仍会让它后面全部重跑。
- **Git worktree 隔离**——用 `isolation: "worktree"` 让并行 agent 在一次性分支上安全编辑。创建失败会带 `reason` 抛错，不会悄悄共用主工作目录。`keepWorktree` 默认 `true`（留给后续合并）；设为 `false` 则在调用结束后删除。残留树可在 `/workflows` 导航器按 **`w`** 打开清理面板：默认全保留；只有运行日志或持久化清单（`worktrees[]`）能对上的树可勾选删除；单靠目录名前缀猜的只展示不可删。删除遵守密封规则（拒 symlink 密封根；只删严格子目录；禁删密封根自身）。**业务仓建议**在 `.gitignore` 加入 `.pi/worktrees/`（worktree 检出树大，易被 `git add -A` 误加）。
- **规划产物**：勿整体 ignore `.pi/plans`（人审）；建议忽略运行态 `**/.pi/plans/**/todos.json`。
- **用量可量化**——报告每个子代理会话的真实 token 与费用；只在需要时添加 run/phase/agent 预算。
- **后台运行可见**——从进度面板或 `/workflows` 导航器查看阶段、agent、模型、fresh/缓存 token、费用和实时 tok/s。
- **质量模式**——用 `verify()`、`judgePanel()`、`loopUntilDry()` 和 `completenessCheck()` 组合，而不用自己重建评审循环。
- **可复用的工作流**——把任何一次运行保存为命令，并从其他工作流中调用 saved 工作流。

## 架构分层

主干依赖单向无环：`commands → manager → workflow → agents → infra`。`ui` 与 `plan` 是旁路：`ui` 只被入口层引用，`plan` 依赖 `manager` 与 `workflow/patterns`（经 artefact materialize 写出 saved 再启动），底层模块不依赖 `plan`；计划与运行用 `args.planRef` 反链。`policy/`（可证明分发）由 `workflow`/`plan` 在分发与 `agent()` 路径上调用，不反向依赖 UI。`manager` 不 import `agents`；`new WorkflowAgent` 只在 `workflow/run.ts`。

```mermaid
flowchart TD
    EXT["pi-extension.ts<br/>扩展入口（注册工具/命令）"] --> CMD["commands/<br/>斜杠命令 · workflow 工具"]
    CMD --> MGR["manager/<br/>运行生命周期：启动/暂停/恢复/事件"]
    CMD --> UI["ui/<br/>进度面板 · 导航器 · 结果投递"]
    PLAN["plan/<br/>/plan 规划（旁路）"] --> MGR
    MGR --> WF["workflow/<br/>脚本解析 + vm 沙箱执行器"]
    WF --> AG["agents/<br/>子代理执行单元"]
    UI -.读取状态.-> MGR
    MGR --> INFRA["infra/<br/>runtime · persistence · models"]
    WF --> INFRA
    AG --> INFRA
    PLAN --> WF
```

一次运行的数据流：

```mermaid
flowchart LR
    A["workflow 执行层<br/>（name / resume；内联仅无头）"] --> B["parseWorkflowScript<br/>静态解析 meta 与调用"]
    B --> M["WorkflowManager<br/>生命周期 · 预算 · 租约 · 暂停/恢复"]
    M --> C["runWorkflow<br/>vm 沙箱"]
    C -->|"agent()"| E["WorkflowAgent<br/>隔离子会话 + 模型路由"]
    E --> F["journal 逐条记录<br/>已付费结果"]
    F --> G[("~/.pi/workflows/<br/>projects/&lt;slug&gt;-&lt;hash&gt;/")]
    M --> H["进度面板 /<br/>/workflows 导航器"]
    M --> I["结果投递 +<br/>workflow:lifecycle 事件"]
```

每个目录另有自己的 `README.md` 说明内部分层与对外接口；总览见 [`src/README.md`](./src/README.md)。

## 对外接口

| 接口 | 形式 | 说明 |
| --- | --- | --- |
| Pi 扩展入口 | `src/pi-extension.ts` 默认导出 `extension(pi)` | 注册 `workflow` / `workflow_control` 工具与全部斜杠命令；处理会话开始/结束与 reload 交接 |
| 宿主工具 | `workflow`、`workflow_control` | 启动/恢复运行；`list` / `status` / `pause` / `resume` / `stop` / `signal` / `resetCheckpoint` 控制。宿主有 `tool_search` 时延迟暴露，没有则会话开始时强制激活；运行一开始会激活控制工具。`workflow` 另附结构化结果，模型看到的正文不变 |
| 斜杠命令 | `/plan`、`/workflows*`、`/workflows-models` 等 | 见下文「命令与运行控制」 |
| 库 API | `src/index.ts` 汇总导出 | 执行（`parseWorkflowScript` / `runWorkflow`）、运行管理（`WorkflowManager`）、持久化（`createRunPersistence` / settings / saved / paths）、模型路由（tier / spec / pre-spawn）、UI（display / navigator / panel）、规划模式（`registerPlanMode` 等）、能力契约（`WORKFLOW_CAPABILITY_CONTRACT`）。**未导出的文件视为内部实现** |
| 生命周期事件 | `pi.events` 订阅 `workflow:lifecycle` | `started` / `resumed` / `paused` / `completed` / `failed` / `stopped` |
| 设置文件 | 三档叠加（后者胜出） | 全局默认 `~/.pi/workflows/settings.json` → 仓内 `<cwd>/.pi/workflows/settings.json` → 项目 `~/.pi/workflows/projects/<slug>-<hash>/settings.json`；模型档位 `model-tiers.json`（全局 + 项目两档）。`PI_CODING_AGENT_DIR` 非空时，`~/.pi/workflows` 改为该配置目录下的 `workflows/`，仓内路径不变。项目键见下文 |
| 运行存储 | `~/.pi/workflows/projects/<slug>-<hash>/` | 版本化运行记录（头 + 增量事件日志）、journal 侧文件、锁、项目级 saved 与 capsules；仓库之外，已结束运行每项目保留最近 300 条。`<slug>` 是工作目录 basename（小写，非 `[a-z0-9._-]` 折成 `-`，最长 48），`<hash>` 是绝对路径 sha256 的前 12 位。用户级 saved 在 `~/.pi/workflows/saved/`。旧的全局 `~/.pi/workflows/capsules` 不再读。落盘约定见 [`src/infra/persistence/README.md`](./src/infra/persistence/README.md) |
| 脚本侧接口 | 沙箱全局函数 | `agent()` / `parallel()` / `phase()` / `verify()` 等，完整签名见下文「支持的工作流能力」 |

## 支持的工作流能力

下表由已安装扩展的能力约定生成。写脚本时按需读 `workflow-authoring` 技能（约束、生命周期、示例）；具体的 route / agentType 仍取决于当前环境。

<!-- BEGIN GENERATED SUPPORTED WORKFLOW CAPABILITIES -->
| Name | Classification | Signature | Options and defaults |
| --- | --- | --- | --- |
| agent | runtime-global | `agent(prompt, options?) => Promise<string \| structured value \| null>` | `label`: string (optional, default derived from phase and call count)<br>`phase`: string (optional, default the current phase)<br>`schema`: plain JSON Schema (optional)<br>`model`: string (optional)<br>`thinking`: "off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" (optional)<br>`tier`: string (optional)<br>`isolation`: "worktree" \| false (optional)<br>`keepWorktree`: boolean (optional, default true)<br>`cwd`: string (optional)<br>`thread`: string (optional)<br>`agentType`: string (optional)<br>`skills`: string[] (optional)<br>`contextMode`: "focused" \| "legacy" (optional, default "focused")<br>`timeoutMs`: number \| null (optional, default run timeout; null disables)<br>`retries`: number (optional, default run retry count)<br>`maxCost`: number (optional)<br>`hostGate`: string \| { command: string; timeoutMs?, cwd?, env?, forceOnReplay? } (optional) |
| parallel | runtime-global | `parallel(thunks) => Promise<Array<unknown \| null>>` | — |
| pipeline | runtime-global | `pipeline(items, ...stages) => Promise<Array<unknown \| null>>` | — |
| workflow | runtime-global | `workflow(savedNameOrScript, childArgs?) => Promise<unknown>` | — |
| verify | runtime-global | `verify(item: unknown, options?: { reviewers?: number; threshold?: number; lens?: string \| string[] }) => Promise<{ real: boolean; realCount: number; total: number; votes: Array<{ real: boolean; reason?: string }> }>` | `reviewers`: number (optional, default 2)<br>`threshold`: number (optional, default 0.5)<br>`lens`: string \| string[] (optional) |
| judgePanel | runtime-global | `judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> } \| undefined>` | `judges`: number (optional, default 3)<br>`rubric`: string (optional, default "overall quality and correctness") |
| loopUntilDry | runtime-global | `loopUntilDry(options: { round: (roundIndex: number) => unknown[] \| Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>` | `round`: (roundIndex: number) => unknown[] \| Promise<unknown[]> (required)<br>`key`: (item: unknown) => string (optional, default JSON.stringify)<br>`consecutiveEmpty`: number (optional, default 2)<br>`maxRounds`: number (optional, default 50) |
| completenessCheck | runtime-global | `completenessCheck(taskArgs: unknown, results: unknown) => Promise<{ complete: boolean; missing?: string[] } \| null>` | — |
| retry | runtime-global | `retry(thunk: (attempt: number) => unknown \| Promise<unknown>, options?: { attempts?: number; until?: (result: unknown) => boolean }) => Promise<unknown>` | `attempts`: number (optional, default 3)<br>`until`: (result: unknown) => boolean (optional, default accepts the first result when omitted) |
| gate | runtime-global | `gate(thunk: (feedback: string \| undefined, attempt: number) => unknown \| Promise<unknown>, validator: (value: unknown) => { ok: boolean; feedback?: string } \| Promise<{ ok: boolean; feedback?: string }>, options?: { attempts?: number }) => Promise<{ ok: boolean; value: unknown; attempts: number }>` | `attempts`: number (optional, default 3) |
| checkpoint | runtime-global | `checkpoint(prompt, options?) \| checkpoint({ kind, checkpointId, payload }) => Promise<unknown>` | `default`: unknown (optional, default required for headless:"default"; omit → abort)<br>`headless`: "default" \| "abort" (optional, default "abort")<br>`kind`: "confirm" \| "input" \| "select" (optional, default "confirm")<br>`choices`: string[] (optional)<br>`timeoutMs`: number (optional) |
| waitForSignal | runtime-global | `waitForSignal(name: string, options?: { timeoutMs?: number }) => Promise<{ name: string; payload?: unknown; at: string }>` | — |
| log | runtime-global | `log(message) => void` | — |
| phase | runtime-global | `phase(title, options?) => void` | `budget`: number (optional) |
| args | runtime-global | `args: unknown` | — |
| cwd | runtime-global | `cwd: string` | — |
| process | runtime-global | `process: { cwd(): string }` | — |
| budget | runtime-global | `budget: { total, spent(), remaining(), costTotal, spentCost(), remainingCost() }` | — |
| script | workflow-tool-input | `script?: string` | — |
| name | workflow-tool-input | `name?: string` | — |
| args | workflow-tool-input | `args?: unknown` | — |
| background | workflow-tool-input | `background?: boolean = true` | — |
| maxAgents | workflow-tool-input | `maxAgents?: number = 1000` | — |
| concurrency | workflow-tool-input | `concurrency?: number` | — |
| agentRetries | workflow-tool-input | `agentRetries?: number = configured value or 0` | — |
| agentTimeoutMs | workflow-tool-input | `agentTimeoutMs?: number = configured default or unbounded` | — |
| tokenBudget | workflow-tool-input | `tokenBudget?: number = configured default or unlimited` | — |
| costBudget | workflow-tool-input | `costBudget?: number = unlimited` | — |
| resumeFromRunId | workflow-tool-input | `resumeFromRunId?: string` | — |
| resumeMode | workflow-tool-input | `resumeMode?: "prefix" \| "replay-completed" = "prefix"` | — |
| forceLiveFromCallId | workflow-tool-input | `forceLiveFromCallId?: string` | — |
| forceLiveFromCheckpointId | workflow-tool-input | `forceLiveFromCheckpointId?: string` | — |
<!-- END GENERATED SUPPORTED WORKFLOW CAPABILITIES -->

## 内置工作流

```text
/deep-research <问题>         带来源核验的网络研究，含引用
/plan <任务>                   受限规划，然后作为工作流分发
```

扩展内置两种模式，都可用 `workflow` 工具的 `name` 调用，也有对应斜杠命令：

- **`deep-research`**——`{ question, angles?, minSupport? }`：用交叉核验的网络来源研究一个问题。研究 agent 会带上两个真正能联网的工具——`web_search`（Bing 检索，`count` 默认 6、最多 10 条）和 `web_fetch`（抓取 URL、剥掉 HTML 返回正文，默认截断到 6000 字符）。它们尽力把请求做好，同时也守住边界：只允许公网 `http`/`https`（私网、环回、链路本地一概拒绝），重定向最多跟 5 跳且每跳复查，响应体最多 2MB，单次请求超时 15 秒。
- **`plan`**——「主会话规划、工作流执行」的执行层：`{ tasks: [...], context? }` 把已规划好的任务并行扇出，返回逐任务 ledger。

`/plan <任务>` 是同一概念的交互入口：它为一个任务进入规划模式（参照官方 plan-mode 示例改造，适配分发）——会话可自由读取和搜索代码库，但写入被限制为规划产物（agentType 定义和 saved 工作流脚本）；shell 默认只读白名单（`curl`/`wget` 仅允许公网 `http`/`https` 字面目标）。每轮先输出一份 `Design:` 文档——规划者写明整体方案、带理由的关键决策和约束——随后是 `Tasks:` / `Agents:` / `Script:` 计划；所有分段都被自动提取，设计文档作为共享上下文传给每个被分发的 agent。在敲定计划之前，规划者还能与你交互：`[PLAN CHOOSE]` 请求会弹出选择面板，供你在候选方案（含推荐）间选择；`[PLAN ASK]` 请求会弹出输入框用于澄清——你的回答会被回传（`plan-mode-answer`），规划继续。有 UI 时 pi 会询问是否**批准并分发**（选项含「批准分发 id@rev」、开启级联/分发权限、「修改计划」；关掉框不分发）；**无 UI 默认留在规划模式**，只有设置 `PI_PLAN_HEADLESS_AUTO_DISPATCH=1` 才自动批准并分发。分发后规划模式保持激活：回传的结果驱动下一轮；`[PLAN COMPLETE]` / `[WORKFLOW COMPLETE]`（无待批 Tasks）或 `/plan exit` 离模。`/plan unlock`（别名 `permission`）放开**规划主会话**的 bash/写入限制（resume 后会清掉，不会跨会话静默保持；**不**传给分发子代理的 TaskPolicy）。默认可再弹批准；**级联**与**分发权限**两闸均开（须确认）可自动再批。也可 `/plan approve [id@rev]` 从斜杠批准。

规划态持久化：进入/退出、权限与轮次变更时向 transcript 追加 `plan-session` 快照（`task`、`round`、`allowPermission` 等；`cascade` 已废弃恒 false）。`session_start` 从最新 `active: true` 快照恢复，但会**清掉** `allowPermission`。无快照或 `active: false` 则规划模式关闭。

**信任边界：** plan 的 tool 钩子只约束规划主会话；分发出去的子代理另走 **Provable Dispatch**（`DispatchCapsule` + 密封 `TaskPolicy` + fail-closed gate），不受 `/plan unlock` 影响——源码改动本就发生在分发阶段。详见下文「可证明分发」与 [`src/sealed-tool-policy/README.md`](./src/sealed-tool-policy/README.md)。

saved 工作流在与内置工作流同名时总是胜出——无论是斜杠命令路径还是自然语言路径——因此保存你自己的 `deep-research` 会在所有地方遮蔽内置版本。

## 命令与运行控制

Pi 可以直接用 `workflow_control` 工具管理后台运行，而不必让你敲命令。它支持 `list`、`status`、`pause`、`resume`、`stop`、`signal` 和 `resetCheckpoint`（清除未结算人工闸；工具路径无 UI confirm，禁与 forceLive* 同传）；针对具体运行的操作使用工作流启动时返回的规范 run ID。`signal` 只投递本进程 `waitForSignal`（运行须为 running/paused；未知 id 不建 bus）。状态输出包含运行状态、当前阶段、agent 数量、活动标签和累计 token 数。

| 命令 | 用途 |
| --- | --- |
| `/workflows` | 执行/运维导航器（新开编排用 `/plan`） |
| `/workflows status <id>` | 观察一次运行，完成时打印其结果 |
| `/workflows pause\|resume\|stop\|rm <id>` | 控制一次运行 |
| `/workflows signal <id> <name> [json]` | 向运行中/暂停的 run 投递 DW 进程内信号（唤醒 `waitForSignal`；**不是** Pi `waitForEvent`） |
| `/workflows rerun-failed <id>` | 从失败步 forceLive（仅 failed；无确认框则取消） |
| `/workflows reset-checkpoint <id> <checkpointId> [--yes]` | 清除未结算人工闸（保持 paused；须确认框或 `--yes`；≠ forceLive） |
| `/workflows save <name>` | 把最新脚本保存为可复用命令 |
| `/workflows run <planId[@rev]>` | 重跑已批准的 plan 脚本（不弹批准框、不改 plan 文件；无批准记录、rev 不符、plan.md 缺失、plan.md / workflow.js 批准后被改动则拒绝；省略 `@rev` 取最近一次批准） |
| `/plan` / `/plan help` | 子命令帮助卡 |
| `/plan <任务>` | 进入规划（复杂任务先澄清；默认可再弹批准；级联与分发权限均开=自动再批；`[PLAN COMPLETE]` / `[WORKFLOW COMPLETE]` / `/plan exit` 离模） |
| `/plan status` | 当前会话与绑定产物 |
| `/plan list` | 列出 `.pi/plans` |
| `/plan show [id]` | 查看产物摘要（默认当前绑定） |
| `/plan approve [id@rev]` | 按修订批准：写成 saved 并启动运行 |
| `/plan unlock [on\|off]` | 放开（或恢复）**规划主会话**的 bash/写入限制；无参则切换。别名 `permission`；resume 后不保持；**不**传给子代理 |
| `/plan exit` | 退出规划模式。别名 `off` |
| `/workflows-progress compact\|detailed\|status\|max <N>` | 实时面板的详细程度（detailed 模式下每阶段最多显示的 agent 数） |
| `/workflows-models` | 查看模型档位与思考层级的映射 |

导航器按键：`↑/↓` 选择 · `PgUp/PgDn` 翻页 · `Home/End` 跳转 · `/` 过滤（运行按名称/ID/状态，已保存工作流按名称/描述）· `enter/→` 打开 · `esc/←` 返回。过滤即时更新可见列表，`enter` 提交草稿；过滤编辑中 `esc` 取消草稿但保留已提交的查询，浏览中 `esc` 先清过滤、再按一次才返回/关闭。运行上 `p` 暂停、`x` 停止、`d` 删除（均再按确认）、`r` 重启、`s` 保存，查看阶段/agent/详情时仍绑定该运行。运行详情还可：`T` 打开 Studio 时间轴（有失败 agent 时滚到该行）；`f` 做 DW Fork-from-journal（`resumeFromRunId` + `prefix`，**不是** Pi `ctx.fork`；须宿主确认框，无则取消；脚本哈希漂移再 confirm）；时间轴上 `r` 对选中的 agent 行做**从指定点重跑**（强制 live；确认卡含费用/嵌套/后续 checkpoint/并行警告；无宿主确认框则取消、不重跑；成功后打开 `w` 清理面板，不自动删）。失败 run 列表显示错码与失败步；按 **`R`** 或 `/workflows rerun-failed <id>` 从失败步重跑（与时间轴 `r` 相同确认流，不是新开 run；小写 `r` 仍是重启新 run）。已中止（aborted）不能 `R`，可用小写 `r` 新开。 **卡住人工确认想重来：** 导航器 **`H`** 或 `/workflows reset-checkpoint <id> <checkpointId>` 清除人工闸（保持 paused，不自动 resume；须宿主确认框或 `--yes`）；**不要**用 `R`（那是失败步 forceLive）。abort 会结束 run；reset 保持同 run。列表有预算时显示已花/预算/剩余，有 `planRef` 时标 `plan id[@rev]`。运行上 **`w`** 打开 **worktree 清理面板**（默认全保留；Space 勾选；Enter/d 删除；**`m`** 把可并的 `pi/wf/…` 分支 merge --no-ff 进**当前检出分支**，须干净工作区与确认；冲突自动 abort）。时间轴 / agents / 详情可见 **hostGate·maxCost**（新跑落盘；旧 run 无则不标；runs 列表不堆）。**`l`** / **`o`** 只读打开该 run 的 `.log` / `.policy.jsonl`（大文件只看尾部；`o` 不是 HMAC 校验；不自动执行 hostGate）。**`y`** 只读打开密封 `policies/<taskKey>.json`（与 `o` 不同；优先时间轴 DENIED 行的 taskKey）。hostGate 摘要是命令截断，**可能含命令行密钥**，与 `.log` 同级，共享截图请谨慎。已保存工作流上 `r` 重命名、`x` 删除（再按确认）；重命名 `enter` 提交、`esc` 取消；名称不能含空白、控制字符或路径分隔符。`q` 退出。


agent 详情默认使用紧凑摘要：已完成的 agent 显示最终结果，活跃 agent 显示提示词和最近两条历史事件。按 `enter` 打开完整的语法高亮翻页器；翻页器内用 `j/k` 或 `↑/↓` 逐行、`PgUp/PgDn` 翻页、`g/G` 跳到首尾、`t` 切换实时尾随模式。

## 运行时参考

| 全局函数 | 作用 |
| --- | --- |
| `agent(prompt, opts)` | 派生一个隔离子代理；可选用 JSON Schema 校验其结果 |
| `parallel(thunks)` | 并发运行 `() => agent(...)` thunks，保持输入顺序 |
| `pipeline(items, ...stages)` | 让 items 依次流过各阶段 |
| `phase(title, { budget? })` | 在实时视图中给工作分组，并可设置阶段预算 |
| `verify` / `judgePanel` | 交叉核验一个结果，或挑选最佳候选 |
| `loopUntilDry` / `completenessCheck` | 反复发现，直到不再出现新发现 |
| `workflow(name, args)` | 内联运行一个 saved 工作流 |
| `checkpoint(prompt, opts)` | 添加一个带日志的人工审批闸门 |
| `waitForSignal(name, opts?)` | 本进程内等待同名信号（`/workflows signal` / `workflow_control`）；**不是** Pi `waitForEvent`，进程退出即丢 |
| `budget` | 查看已花的真实 token 与剩余额度 |

| agent 选项 | 说明 |
| --- | --- |
| `tier` | `small`、`medium` 或 `big` 模型路由 |
| `model` | 确切的 `provider/modelId` 或 `provider/modelId:thinking`；覆盖 `tier` |
| `agentType` | 命名角色、工具与模型的定义 |
| `isolation` | 使用 `"worktree"` 实现无冲突的并行编辑 |
| `schema` | 用于校验结构化结果的 JSON Schema |
| `label` / `phase` | 展示标签与阶段覆盖 |
| `timeoutMs` / `retries` | 可选的单 agent 超时与可恢复失败重试 |

除非设置 `schema`，否则 `agent()` 解析为纯文本——仅仅让模型「返回 JSON」的提示词不会改变这一点，而且从未解析的文本上读字段会静默失败（得到 `undefined` 而不是报错），这可能让整组 `parallel()` 调用看起来「全部成功」，实际每个结果都不可用。未设置 schema 时要防御性地解析和校验，并标记无法解析的内容而不是丢弃它：

```js
function parseOrFlag(text, requiredKeys) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  try {
    const value = JSON.parse(fence ? fence[1] : text);
    if (value && typeof value === "object" && requiredKeys.every((k) => k in value)) return { ok: true, value };
  } catch {
    // fall through
  }
  return { ok: false, raw: text };
}
```

只要结果形状对下游重要，就优先用 `schema`（JSON Schema 校验 + 有界修复），而不是临时解析。

<details>
<summary><strong>模型档位与运行控制</strong></summary>

模型档位位于 `~/.pi/workflows/model-tiers.json`，项目文件 `~/.pi/workflows/projects/<slug>-<hash>/model-tiers.json` 覆盖全局（项目键优先），接受 Pi CLI 风格思考后缀：

```json
{
  "tiers": {
    "small": "openai-codex/gpt-5.4-mini:low",
    "medium": "openai-codex/gpt-5.4:medium",
    "big": "openai-codex/gpt-5.5:xhigh"
  }
}
```

用 `/workflows-models` 编辑；它会根据 cwd 识别范围，可以保存到项目或全局文件。项目保存会写出已解析的完整映射，包括当前从全局继承的键。没有配置时，扩展按能力提示对已鉴权模型排序，并在可能时分配不同模型。

省略的 `tokenBudget` 和 `agentTimeoutMs` 使用配置的 `defaultTokenBudget` 与 `defaultAgentTimeoutMs` 设置；没有它们时，运行无限制、也没有硬性的每 agent 超时。需要显式闸门时再按运行或按 agent 添加。`concurrency` 上限为 16；`agentRetries` 只重试可恢复的失败。设置按顺序加载（后者胜出）：全局 `~/.pi/workflows/settings.json` → 仓内本地 `<cwd>/.pi/workflows/settings.json` → 已有的外部项目覆盖 `~/.pi/workflows/projects/<slug>-<hash>/settings.json`。仓内默认值可以纳入版本控制并随仓库共享，外部项目覆盖仍是用户私有的。`defaultTokenBudget` 是调用前的软门限，高层的 `null` 会取消低层的预算。

`~/.pi/workflows/settings.json` 里还能配：`defaultConcurrency`（默认并发上限）、`defaultAgentRetries`（默认重试次数）和 `excludeSubagentTools`（不让子代理继承宿主工具）。

无 schema 的 agent 调用若返回纯空白文本，属于可恢复的 `AGENT_EMPTY_OUTPUT` 失败，会像其他失败一样重试。有些模型偶尔会在本应正常的首次尝试上触发此情况；如果你主要用这类模型来跑 agent，就设 `agentRetries: 1-2`，别把孤立的空输出当成运行失败。

暂停并恢复一次运行会保留它启动时的限额——`maxAgents`、`agentTimeoutMs`、`concurrency` 和 `agentRetries` 会延续而不是回退到默认值，`tokenBudget` 的统计在暂停期间是累计的，因此运行不能靠暂停再恢复来重置花费。

</details>

<details>
<summary><strong>存储、恢复与持久化会话</strong></summary>

扩展状态默认位于仓库之外的 `~/.pi/workflows`。`PI_CODING_AGENT_DIR` 非空时，主目录改为该配置目录下的 `workflows/`（经 `getAgentDir()`），已有文件不搬家，仓内 `<cwd>/.pi/workflows` 不变：

- 全局设置与档位：`~/.pi/workflows/settings.json` 和 `model-tiers.json`
- 项目运行、日志、锁、项目级 saved、capsules 与可选档位覆盖：`~/.pi/workflows/projects/<slug>-<hash>/`（键算法见「对外接口」）。用户级 saved：`~/.pi/workflows/saved/`
- 仓内本地 `<cwd>/.pi/workflows/settings.json` 也会被读取作为共享默认值，位置在全局设置与外部项目覆盖之间。该路径相对于传入的项目 cwd，不向上搜索父目录；缺失、损坏或非法的文件都被忽略。保存设置仍然只指向全局或外部项目覆盖，绝不写进仓内文件。

子代理默认在内存中。设置 `persistAgentSessions: true` 可把完整转录保留在 Pi 的标准会话目录。这会为每个 agent 生成一个文件，且可能存放 agent 读到的敏感材料，所以要刻意启用。

未打标签的 agent（既未给 `model` 也未给 `tier`）默认在存在 `model-tiers.json` 时落到 `medium` 档。设置 `inheritMainModel: true` 可改为让它们继承会话当前的主模型，因此工作流会跟随你正在使用的模型（包括中途 `/model` 切换，只影响之后启动的运行）。显式 `model`/`tier`、agentType 模型与阶段模型一概不受影响。

已完成的后台运行会把完整结果持久化到项目 run JSON 中。如果可见摘要被截短，结果交付时会附上该文件的路径。其他扩展可通过 `pi.events` 订阅 `workflow:lifecycle`（started / resumed / paused / completed / failed / stopped）。

进程内会话替换（`/reload`、`/new`、恢复、fork）在已安装扩展版本未变时会保留活跃的 workflow manager。因此正在运行的后台任务会继续流式更新进度、保持可控，并把结果投递到替换后的会话。如果包版本变化，或进程即将退出，活跃运行会被暂停到日志恢复路径上，而不是混用扩展版本或在拆除后继续烧 token。进程重启走同一持久日志路径，把中断的运行标成 paused，之后可以安全续跑。

已结束的运行（完成、失败或中止）会完整保留在磁盘上，每个项目保留最近 300 条为上限——更早的被先淘汰，运行中或暂停的运行绝不动。删 run / 保留淘汰时一并清掉伴生 `.log`、`.policy.jsonl` 与 `runs/<runId>/`（密封 policies）；目录若是 symlink 只去链接、不跟目标。默认只在内存里保留最近 20 条终态，方便马上再打开；更早的已完成运行仍会出现在 `/workflows` 和 `workflow_control list` 中，只是从磁盘读回而非内存。库集成方可以调这两个上限——`WorkflowManager` 上的 `maxTerminalRunsInMemory` 与 persistence/run.ts 层的 `maxTerminalRunsOnDisk`。

## 可证明分发（Provable Dispatch）

批准 `/plan` 分发时，扩展签发一份 **DispatchCapsule**（钉住计划内容哈希、脚本 `scriptRev`/sha256、逐任务 **TaskPolicy**）。每个 `agent()` 启动前写密封策略、断言 policy-gate 已挂上；缺 gate / 哈希漂移 → **fail-closed**，不启动子代理。

- **观测：** 策略拒绝进 sidecar（`<runId>.policy.jsonl`），可带本地 HMAC；Studio 时间轴红条只认 **校验通过的 sidecar**。主 logs 里的 `policy.denied` 前缀只是 claim（log-only），不升格为已校验拒绝。HMAC 防本机无钥篡改，**不是**跨权证明。
- **脚本漂移：** resume / 导航器 Fork 时若脚本相对批准哈希变化 → UI `confirm`，无 UI 则失败。
- **信号：** 脚本里 `waitForSignal(name)`；用 `/workflows signal` 或 `workflow_control` 的 `signal` 投递。DW **进程内**总线，不是 Pi `waitForEvent`，也不是跨机器 durable sleep。
- **Fork-from-journal：** 导航器 `f` = DW `resumeFromRunId` + `prefix` 重放，明确不是会话/`ctx.fork`；无宿主确认框则取消（与 `r`/`R` 一致）。
- **Worktree 清理：** 导航器 `w` → 按 run 列出 `.pi/worktrees` 相关树；默认全保留（无一预勾选）；可删靠本 run 的 `worktree kept:` 日志或持久化清单（`worktrees[]`）；单靠目录名前缀猜的、以及扫盘+git 但对不上本 run 日志或持久化清单（`worktrees[]`）的，只展示不可删；running/pending 整表只读；未知 path 整批拒绝。删除拒 symlink 密封根，只删密封根下的严格子目录，禁止删密封根自身。重跑不会自动删旧树。业务仓建议 ignore `.pi/worktrees/`（见上文「Git worktree 隔离」）。

- **从指定点重跑：** `/workflows rerun <runId> <callId|checkpoint:<id>>`、`/workflows rerun-failed <runId>`、导航器时间轴 `r`，或失败 run 上的 **`R`（从失败步）**。与 `prefix` / `replay-completed` **正交**：该点起强制 live（即使 hash 命中）；下界默认不落盘，`persistForceLiveFrom: true` 会拒绝。未结算 HITL（waiting/resuming）时拒绝；aborted 不能 `R`（既有 resume 门闩）。父帧 forceLive 时嵌套子工作流全部重新执行（不重放子 journal）。**不是** fork 树，也不是 Pi `ctx.fork`，也不是「重答」waiting 闸。 重答未结算闸请用 **`H` / `reset-checkpoint`**（清除人工闸后重新 attach），不要用 forceLive 冒充。

**路径闸限制（字面量 / token 级）：** 静态抽取命令里的路径与模式，**不是** bash AST，拦不住任意间接引用。在 `worktree-only` / `readonly-probe` 下，命令串里未解析的 `$var` / `$''` / `$(…)` / 反引号会 deny。

**已覆盖要点（P1.1/P1.2）：** shell `-c` 包装——短名与绝对/相对路径的 `bash|sh|zsh|dash|ash|ksh`（含 `env`/`busybox`、`command|builtin|exec` 空格前缀、`-lc`、`--noprofile`、取值 flag `-o`/`-O`/`+o`/`+O`/`--rcfile`/`--init-file`；串内 `$` → deny）。

**仍可能漏网：** shell **别名**、名单外的解释器（如 `mksh`/`yash`）、命令粘在一起中间没空格的写法（常见空格分隔的 `command bash -c` 已命中）。

**Path B（P1.5）：** ALS 密封下，WorkflowAgent 组装并交给 session 的 `customTools` 表会包装 `execute`，与 Path A `tool_call` 共用同一 `evaluateSealedToolCall`。覆盖面 = 该表内工具；`registerTool` / 宿主 MCP / 表外内置工具由下面的 P3/P4 守卫另行拦截；宿主侧包装前泄漏的原引用不在覆盖范围内。

**Path B 旁路守卫（P3/P4）：** 密封下，包装时把密封绑定固定进闭包（离开 ALS 或没有 ctx 也不会掉回「无绑定放行」）；会话创建后、首次 prompt 前，在 agent 循环的 `beforeToolCall` 上装一道守卫：**不在已包装 customTools 里的工具名一律拒绝**，并发 `policy.denied`，同时尽量把它从已启用列表里摘掉。嵌套 `ctx.executeTool` 走 session 的 `_beforeToolCall`，与顶层共用同一面判定；注册表里未覆盖工具的 `execute` 再包一层表面拒绝。因此 `registerTool`、宿主 MCP、未覆盖内置工具在顶层与嵌套路径上都会被拒。守卫装不上（会话没有 `agent`；或正式 AgentSession 缺 `_beforeToolCall` / `_toolRegistry`）→ 抛错，不启动。`baseToolsOverride` 在 pi SDK 1.2.0–1.3.0 上**不起作用**（SDK 不转发该字段），所以它的键**不**计入已覆盖集合。限制：宿主代码直接持有的原始工具引用不在约束内；扩展热重载若重建注册表会冲掉注册表密封层（`_beforeToolCall` 钩子仍在）；守卫只判「是否在已包装面内」，内容判定仍由 Path A/B 负责。

**工具沙箱（P3，opt-in）：** `DW_TOOL_SANDBOX=subprocess|container`，或 `WorkflowAgentOptions.toolSandbox`（只有宿主能设，工作流脚本改不了）。默认 `off`。只对带密封的受管 `agent()` 生效；开了却没有密封、模式写错、缺 docker / 缺本地镜像、容器根路径不合格、或注入的工具与 `read`/`bash`/`write`/`edit` 同名 → 抛错，**不**悄悄回到宿主直跑。

| 工具 | `subprocess` | `container` |
| --- | --- | --- |
| `bash` | **轻量**子进程（不是隔离边界）：env 白名单、空 `HOME`/`TMPDIR`、cwd 落在密封读写根内；超时/中止/输出超限杀进程组；默认 600s 上限 | `docker create` + `docker start -a`：`--network none --pull=never --cap-drop ALL --read-only --entrypoint bash`，另带 pids / memory / cpus 上限；用 `--mount type=bind` 只挂密封根（写根 rw、读根 ro；根必须已存在），写根顶层 `.git` / `.husky` / `.githooks` 叠只读；`/tmp` tmpfs（nosuid,nodev,noexec） |
| `read` / `write` / `edit` | 宿主进程内按 realpath 限根，`O_NOFOLLOW` 打开；写 / 编辑拒 `nlink>1`；写 / 编辑 / mkdir 还会拒绝路径里含 `.git` / `.husky` / `.githooks` 目录的目标（根以下任意深度，目录名大小写不敏感）；非常规文件（FIFO 等）拒 | 同 `subprocess`（这三个工具不进容器） |

**限制：**
- `subprocess` **没有**操作系统级的文件系统 / 网络隔离，同 UID 的命令仍能读 cwd 之外的路径、发起网络；只靠 Path A/B 词法判定加 cwd / env / `HOME` 约束。命令退出后只会清扫**同一进程组**，`setsid` / 双 fork 脱离出去的后台进程会继续活着；退出 250ms 之后才产生的后台输出会丢。
- `container` 的写入与只读叠加：
  - 写根以 rw 挂进去，容器内的写入**会落在宿主磁盘上**；`package.json` scripts、`Makefile`、`.envrc`、CI 配置等仍可写，根内 `.env` 在容器里也看得见；宿主预先建的、指向根外文件的硬链接在容器里可写穿。
  - 只读叠加只覆盖每个写根**顶层**已存在的 `.git` / `.husky` / `.githooks`（含 worktree 的 `.git` 文件）；顶层若是 symlink 或叠加路径含 `,` `"` 等字符 → fail-closed。嵌套 `sub/.git`、`node_modules/.husky`、容器内新建的 `.git` 不在保护范围内。
  - 没有可写路径白名单（需策略字段）；整棵 writeRoot 仍是 rw。
  - 容器的清理：先等 `docker create` 执行完（避免 CLI 被杀后 daemon 才建出容器，留下 `Created` 状态的孤儿；前提是 create 在 120 秒内完成，见下一条）；超时、中止或输出超限时按名 `docker kill`，返回前再 inspect → `rm -f` 重试，最多 10 秒；超时仍没删掉就放弃重试、不抛错，但会 `console.warn` 一次，此时可能残留容器。
  - 容器创建阶段不可中断：超时 / 中止要等 `docker create` 结束才生效，所以 `timeout` 不等于 exec 的最大耗时；create 自身上限 120 秒，超过会杀掉 CLI，daemon 之后仍可能建出 `Created` 孤儿。宿主进程被强杀时，正在运行的容器会残留（容器内没有自带的运行时长上限）。容器上的 `--label dw-tool-sandbox=<id>` 只用于观测，没有按标签的清扫。 怀疑残留时可复制诊断（**只读**，勿按 label 批量 `rm`）：

```bash
docker ps -a --filter label=dw-tool-sandbox --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}'
```

或 `/workflows docker-sandboxes`（docker 不可用则明确报错）。正常清理仍按容器名 `dockerEnsureGone`。
- `container` 的根路径校验是**有限名单**（精确 / 前缀 / `$HOME` 下的凭据目录 / symlink 根），名单外的敏感目录不会被拦。
- `container` 的网络一律是 `none`；TaskPolicy 里写了 `public-http` / `allowlist` 也放不开（没有代理实现），实际比策略更严。
- `container` 的验证环境：docker 26.1.5（rootful、vfs）；网络只验证了容器内没有外部网卡；rootless / podman / Docker Desktop / 远端 daemon 未验证。
- 读写类工具只做 realpath 限根，**不是**在子进程里执行；realpath 检查与 open 之间有目录级竞态；读不拒硬链接（硬链接可能读到同盘根外文件的内容）。沙箱模式下注入 `grep`/`find`/`ls` 会被拒（它们在宿主上执行、没法做 realpath 约束）；其它保留的宿主构造期基础工具不受 realpath 约束。
- `isSensitivePath` 是词法名单：已覆盖 `.env*`、`.ssh`、`.gnupg`、`.git/config`、`.git/hooks`、`.npmrc`、`.netrc`、`.git-credentials`、`id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519` 开头的文件名（任意后缀，如 `id_ed25519_github`、`id_rsa2`；只放行 `.pub` 公钥，不按源码扩展名放行，所以 `id_rsa_test.go` 之类也会被拒）、`.aws/credentials`；名单外的凭据文件（如 `~/.config/gh/hosts.yml`、云厂商 CLI 的其它 token 文件）不算敏感。这份名单对所有密封运行生效（含默认的非沙箱 Path A/B），不只是工具沙箱。

**真 host loader：** `prepareAgentPolicyGate` 在工厂断言之后仍经宿主 `discoverAndLoadExtensions` 加载真 gate，并要求注册 `tool_call`；缺路径 / 无 handler → fail-closed。工厂 mock **不等于**「子会话已加载」；也不覆盖带真 LLM 的完整 `agent()` 回合。

**P2.1 编排沙箱：** 环境变量 `DW_ORCHESTRATOR_SANDBOX`（`worker`｜`subprocess`｜`container`）在 `runWorkflow` 入口断言后，选定传输方式。

| 模式 | 实际行为 |
| --- | --- |
| `worker`（默认） | 宿主内 `worker_threads` + vm + 宿主 SAB |
| `subprocess` | 真 `fork(script-subprocess)` + 子进程 env allowlist 剥离；子进程内再开 Worker + **本地** SAB；跨进程预算经 IPC `sync-result` |
| `container` | `docker create` + `docker start -a -i`：`--network none --pull=never --cap-drop ALL --read-only --security-opt no-new-privileges`（另带 pids / memory / cpus 上限）+ stdout NDJSON / stderr 日志；需本机 docker 与**本地已有**镜像；缺 docker / 缺镜像 / 缺入口 → fail-closed，**不**降回 worker |

**限制：** SharedArrayBuffer **不能**跨进程；`agent()` RPC 仍在**宿主**执行（不是完整工具沙箱）；subprocess 仍同 UID，并和宿主共用网络命名空间；`--pull=never` 只禁止这次容器创建时的隐式 pull，不等于任意进程隔离、任意工具沙箱，也不等于已经禁掉一切 pull。细节见 [`src/workflow/README.md`](./src/workflow/README.md) 与 [`src/workflow/process-sandbox.ts`](./src/workflow/process-sandbox.ts)；策略边界见 [`src/sealed-tool-policy/README.md`](./src/sealed-tool-policy/README.md)。

## 确定性与限制

工作流脚本默认在独立的 `worker_threads` Worker 里跑 Node `vm`（带堆内存 `resourceLimits`，同步执行最多 1000ms）。这保证编排确定、同步死循环不拖垮主线程，但**不是**进程级隔离，也不是防恶意脚本的安全沙箱——脚本仍可通过 `agent()` 用到宿主分配的工具。`Date.now()`、`Math.random()`、无参 `new Date()`、`require`、`import`、文件系统和网络在编排脚本里都不可用。子代理使用分配给它们的工具；编排器保持确定，日志重放才可靠。可选 `DW_ORCHESTRATOR_SANDBOX=subprocess|container` 会把**编排脚本**改到 OS 子进程或容器里跑（见上「P2.1」）；`agent()` 工具调用仍回宿主。工具执行体另有 opt-in 的 `DW_TOOL_SANDBOX`（见上「P3」）：`subprocess` 是轻量约束（env/cwd/生命周期），不是隔离边界；`container` 的写入仍会落到宿主磁盘（验证环境见上「限制」）。

journal 侧文件写失败时运行照常继续，但会打进运行日志；只有 `journalStatus: complete` 时，resume 才保证不必重花已付费 agent 的 token。

日志重放——包括通过 `resumeFromRunId` 的编辑后恢复——按**位置调用序号**匹配缓存的 agent 结果。缺省 `prefix`：就地编辑某个 `agent()` 的提示词，会在该调用之前复用缓存、并从它之后的调用开始重跑。`resumeMode: "replay-completed"` 时，同一次 `parallel()` / `pipeline()` 里已经做完的调用可以跨过没跑完的缺口；改过的调用仍会让它后面全部重跑。在其前面插入、删除或重排 `agent()` 调用会改变它们的位置序号（不匹配的调用只是重跑——不会崩溃）。

只有以真实结果结束的调用才会被记录——所有尝试都以可恢复失败告终（包括只产生过 `AGENT_EMPTY_OUTPUT` 的调用）永远不会被缓存。因此用 `resumeFromRunId` 恢复这样的运行，缺省会从缓存重放此前已成功、且排在第一个缺口之前的调用，并重跑那个缺口及其后的一切。选择 `replay-completed` 后，和缺口同一次扇出、已经做完的调用也会重放。这次选择会记在运行上，之后的恢复沿用它，除非再显式改掉。