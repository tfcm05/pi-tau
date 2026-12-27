# Pi Tau

名字取 τ（= 2π）：把 π 补成一个完整的圆。给 Pi 的 Agent 加一层：把工作委派出去，并管好这些执行的边界——`/goal` 从目标推进到验收，`workflow` 用受约束的 JavaScript 编排多个子 Agent，`ask` 在过程中向用户发问，`permission`、`sandbox`、`worktree` 决定它们能读写什么、能不能联网、在哪个工作目录里干活。并发 Agent 各自使用 Pi 上下文，默认并不隔离工作目录或操作系统。

## 快速上手

源码版请先安装依赖并运行 `npm run build`，再让 Pi 加载这个扩展包。依赖的 Pi 包版本固定为 1.6.0：`peerDependencies` 与 `devDependencies` 一致，按仓库里的 `pnpm-lock.yaml` 安装即可。

```text
/goal 梳理导出接口的参数，补齐文档并读回核对
/workflows
```

第一行是 Goal 模式：模型决定下一步，按任务难易度维护一份计划文档。第二行查看运行记录；启动 Workflow 由模型调用 `workflow` 工具完成（内置 `plan` 只并发派发已列出的任务，不创建 Goal，也不是审批入口）。内置 `deep-research` 用于联网研究，需相应工具与网络可用。命名解析顺序为项目已发布模板 → 用户已发布模板 → 内置模式。手工放进 `saved/` 的普通文件不会注册模板或斜杠命令。

## 编排示例

普通会话可把以下代码作为 `workflow` 工具的 `script`，不含 Markdown 围栏。脚本负责拆分、检查和传值，宿主负责执行。默认后台启动，返回的 `runId` 可用于查看进度。

```js
export const meta = {
  name: "entry_review",
  description: "分别梳理入口，再交叉核对",
  phases: ["Inspect", "Compare"],
};

await phase("Inspect");
const parts = ["命令入口", "工具入口"];
const notes = await parallel(parts.map(part => () =>
  agent("只读检查" + part + "，列出职责和对应文件。", { label: part })
));
if (notes.some(note => typeof note !== "string" || !note.trim())) {
  throw new Error("Missing review evidence");
}

await phase("Compare");
return await agent("根据以下记录核对职责是否一致：" +
  JSON.stringify(parts.map((part, i) => ({ part, note: notes[i] }))),
  { label: "核对" });
```

- 阶段可省略。声明多个阶段时按顺序 `await phase(...)`，等本阶段工作结算再前进。已失败的调用即便被脚本捕获，也会阻止显式阶段通过。成功返回一段「缺少信息」的文本却不会自动失败，应在脚本中校验业务结果。
- `parallel` 接收函数而非已创建的 Promise，结果按输入顺序排列。并发上限 16，默认每次执行允许 1,000 个逻辑 Agent 调用（可设置），重放也占逻辑调用数。按档位或具体模型路由；用量按可得增量记账，估算值不代表账单。
- 运行不等于另存模板。要复用普通脚本，可用 `workflow_control` 的 `save`；保存的是脚本，不是原有输入、运行历史或专用工具集。
- 工作树按需开启，`isolation: "worktree"` 创建失败不回退到共享目录。按次设置 `keepWorktree`，默认保留；保留的树由 worktree 模块自己的登记册（`.pi/worktrees/<id>.json`）记录归属，用 `worktree` 工具或 `/worktree` 盘点、删除、合并。工作树用来分开改动，不提供文件访问隔离；建议将 `.pi/worktrees/` 加入项目的忽略规则。

## 文档入口

本页描述实际可用的扩展功能；[系统设计](docs/design/index.md)定义正式契约，不是当前功能清单。编写工作流使用随扩展安装的 [workflow-authoring Skill](src/workflow/skills/workflow-authoring/SKILL.md)。术语见[术语表](docs/i18n/glossary.md)。

## 对外接口

| 接口 | 形式 | 说明 |
| --- | --- | --- |
| Pi 扩展入口 | `dist/index.js` | 先加载编译后的薄壳，再绑定运行时、命令和会话事件 |
| 主会话工具 | `ask`、`goal` | 前者向用户询问缺失的事实或偏好；后者读写 Goal 的计划文档（普通 Markdown，按需写），并报告 complete（带验证证据）或 blocked（带具体原因）。不签发任何授权 |
| Workflow 工具 | `workflow`、`workflow_control` | 前者启动或按原定义重建；后者支持 `list`、`status`、`stop`、`recover`、`delete`、`logs`、`save`。工具不会替用户确认重做风险 |
| 工作树工具 | `worktree` | `list` 盘点保留的隔离工作树；`prune <ids>` 删除、`merge <ids>` 合并 `pi/wf/*` 分支。删除/合并由工具内部独立确认 |
| 斜杠命令 | `/goal`、`/permission`、`/sandbox`、`/workflows`、`/worktree` | 见下文「命令与运行控制」 |
| 生命周期事件 | `pi.events` 订阅 `pi-tau:lifecycle` | `started` / `reattached` / `detached` / `completed` / `failed` / `stopped` |
| 设置文件 | 三档叠加（后者胜出） | 全局 `~/.pi/workflows/settings.json` → 仓内 `<cwd>/.pi/workflows/settings.json` → 项目 `~/.pi/workflows/projects/<slug>-<hash>/settings.json`；档位 `model-tiers.json` 只有全局 + 项目两档。`PI_CODING_AGENT_DIR` 非空时主目录改为该配置目录下的 `workflows/`。 |
| 运行存储 | `~/.pi/workflows/projects/<slug>-<hash>/` | 版本化运行记录（含调用事实和检查点）、锁与项目级 saved；在仓库之外，已结束运行每项目保留最近 300 条。`<slug>` = 工作目录 basename（小写、最长 48），`<hash>` = 绝对路径 sha256 前 12 位。用户级 saved 在 `~/.pi/workflows/saved/`。 |
| 脚本侧接口 | 沙箱全局函数 | `agent()` / `parallel()` / `phase()` / `verify()` 等，完整签名见下文「支持的工作流能力」 |

## 支持的工作流能力

下表由已安装扩展的能力约定生成。写脚本时按需读 `workflow-authoring` 技能（约束、生命周期、示例）；具体的 route / agentType 仍取决于当前环境。

<!-- BEGIN GENERATED SUPPORTED WORKFLOW CAPABILITIES -->
| Name | Classification | Signature | Options and defaults |
| --- | --- | --- | --- |
| agent | runtime-global | `agent(prompt, options?) => Promise<string \| structured value \| null>` | `label`: string (optional, default derived from phase and call count)<br>`userId`: string (optional, default the agentType's userId, else none)<br>`phase`: string (optional, default the current phase)<br>`schema`: plain JSON Schema (optional)<br>`model`: string (optional)<br>`thinking`: "off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" (optional)<br>`tier`: string (optional)<br>`isolation`: "worktree" \| false (optional)<br>`sandbox`: boolean (optional, default false)<br>`keepWorktree`: boolean (optional, default true)<br>`cwd`: string (optional)<br>`thread`: string (optional)<br>`agentType`: string (optional)<br>`skills`: string[] (optional)<br>`contextMode`: "focused" \| "legacy" (optional, default "focused")<br>`timeoutMs`: number \| null (optional, default run timeout; null disables)<br>`retries`: number (optional, default run retry count)<br>`maxCost`: number (optional)<br>`hostGate`: string \| { command: string; timeoutMs?, cwd?, env?, forceOnReplay? } (optional) |
| parallel | runtime-global | `parallel(thunks) => Promise<Array<unknown>>` | — |
| parallelSettled | runtime-global | `parallelSettled(thunks) => Promise<Array<{ok:true,value} \| {ok:false,error}>>` | — |
| pipeline | runtime-global | `pipeline(items, ...stages) => Promise<Array<unknown \| null>>` | — |
| workflow | runtime-global | `workflow(savedNameOrScript, childArgs?) => Promise<unknown>` | — |
| verify | runtime-global | `verify(item: unknown, options?: { reviewers?: number; threshold?: number; lens?: string \| string[] }) => Promise<{ real: boolean; realCount: number; total: number; votes: Array<{ real: boolean; reason?: string }> }>` | `reviewers`: number (optional, default 2)<br>`threshold`: number (optional, default 0.5)<br>`lens`: string \| string[] (optional) |
| judgePanel | runtime-global | `judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> }>` | `judges`: number (optional, default 3)<br>`rubric`: string (optional, default "overall quality and correctness") |
| loopUntilDry | runtime-global | `loopUntilDry(options: { round: (roundIndex: number) => unknown[] \| Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>` | `round`: (roundIndex: number) => unknown[] \| Promise<unknown[]> (required)<br>`key`: (item: unknown) => string (optional, default JSON.stringify)<br>`consecutiveEmpty`: number (optional, default 2)<br>`maxRounds`: number (optional, default 50) |
| completenessCheck | runtime-global | `completenessCheck(taskArgs: unknown, results: unknown) => Promise<{ complete: boolean; missing?: string[] } \| null>` | — |
| retry | runtime-global | `retry(thunk: (attempt: number) => unknown \| Promise<unknown>, options?: { attempts?: number; until?: (result: unknown) => boolean }) => Promise<unknown>` | `attempts`: number (optional, default 3)<br>`until`: (result: unknown) => boolean (optional, default accepts the first result when omitted) |
| gate | runtime-global | `gate(thunk: (feedback: string \| undefined, attempt: number) => unknown \| Promise<unknown>, validator: (value: unknown) => { ok: boolean; feedback?: string } \| Promise<{ ok: boolean; feedback?: string }>, options?: { attempts?: number }) => Promise<{ ok: boolean; value: unknown; attempts: number }>` | `attempts`: number (optional, default 3) |
| log | runtime-global | `log(message) => void` | — |
| phase | runtime-global | `phase(title, options?) => Promise<void>` | `budget`: number (optional) |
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
| reattachFromRunId | workflow-tool-input | `reattachFromRunId?: string` | — |
| replayPolicy | workflow-tool-input | `replayPolicy?: "prefix" \| "replay-completed" = "prefix"` | — |
| forceLiveFromCallId | workflow-tool-input | `forceLiveFromCallId?: string` | — |
<!-- END GENERATED SUPPORTED WORKFLOW CAPABILITIES -->

## 命令与运行控制

扩展只注册五个斜杠命令，子命令一层平铺。

| 命令 | 用途 |
| --- | --- |
| `/goal <目标>` | 记下目标并开始自动推进（计划文档按任务难易度按需写） |
| `/goal`、`/goal status` | 查看目标、状态、轮次、证据/阻塞原因与计划文档；交互界面下打开面板（继续 / 暂停 / 退出），无终端界面时直接输出 |
| `/goal pause`、`/goal resume` | 暂停自动续跑 / 恢复并立即触发一轮推进（也会重置连续自动回合计数） |
| `/goal stop` | 退出 Goal，不再自动推进；计划文档保留 |
| `/permission` | 打开当前会话临时全开菜单（bash / 全部 tool / 指定工具 / 状态 / 关闭 / 退出） |
| `/permission bash`、`/permission tool [<name>]` | 当前会话临时全开 bash / 指定 tool；`tool` 不写工具名默认全部 tool（不含 bash，bash 与 tool 独立）。只跳过 `ask`，显式 `deny` 仍拦截 |
| `/permission status`、`/permission off` | 查看 / 清空当前会话的临时全开（仅内存，不写规则文件） |
| `/sandbox` | 无参数在当前会话的 `off` ↔ `subprocess` 之间切换沙箱策略 |
| `/sandbox off`、`on`、`subprocess`、`container`、`status` | 显式设置后端（`on` 等同 `subprocess`）/ 查看当前会话策略 |
| `/sandbox key=value ...` | 修改策略字段 `mode` / `image` / `readRootExtra` / `writeRootExtra`（逗号分隔）/ `net` / `bash`；`image=` 清空镜像回默认 |
| `/workflows` | 列出本会话的运行记录（同 `list`） |
| `/workflows status <id>`、`logs <id>` | 查看单次运行 / 日志尾部 |
| `/workflows stop <id>` | 手动停止，保留进度 |
| `/worktree`、`/worktree list` | 盘点保留的 worktree（id、状态、可删 / 可并判定、归属、路径） |
| `/worktree prune <id...>`、`merge <id...>` | 删除可删的工作树 / 把可并分支并入当前检出（都要确认） |
| `/workflows models`、`progress`、`help` | 模型档位、进度面板设置、命令帮助 |

`/workflows` 只保留人要看和要决定的部分。启动、续跑、保存、删除等动作由模型用 `workflow` 与 `workflow_control` 工具执行，命令面不再重复一遍。

`/worktree` 只看和清理 worktree 模块自己登记的工作树；`workflow` 运行记录、`/workflows` 与它互不依赖。

**询问。** 只有 Pi 主会话可以提问，普通对话和 Goal 都可以使用。缺具体值时直接填写；有取舍时可以选择一个方案、自己填写或稍后回答。子 Agent 和 Workflow 只把缺失信息交回调用方。回答只提供信息，不批准执行，也不恢复中断的写入。

**Goal。** Goal 是一条目标陈述加一份可选的 Markdown 计划文档，带最小当前状态（active / paused / blocked / complete）；不存在逐步审批，也不签发授权。Goal 激活时在 Pi 的 `agent_before_settle` 边界受限续跑：用户中断、错误、无进展或连续自动回合到上限都会暂停。模型决定下一步，按任务难易度决定要不要维护文档；只有验证后才带证据 complete，持续阻塞才带原因 blocked。权限一律由 `permission/rules` 的规则组决定，是否调用 `workflow` 由模型自己判断。详见[主会话交互契约](docs/design/interfaces.md#主会话询问与-goal)。

**没有批准环节。** 系统里不存在审批或授权记录：工具能不能直接跑，只由 `permission/rules` 的规则组决定。要禁止某项操作就写规则（`deny`），要放开就写 `allow`；规则决定后工具直接执行，不再问一遍。重跑、删除、合并这类带外部副作用或不可逆的操作由调用方当场确认范围，那不叫授权凭证。

**重开会话。** Goal 的当前状态作为带版本快照随会话分支恢复；恢复时 active 会先呈现为 paused，用 `/goal resume` 继续。子 Agent 对话、Workflow 步骤结果和 Goal 文档是三种独立记录：不保存子 Agent 对话，仍可复用 Workflow 已提交的结果。

需要机器验证就自行发起测试或构建；文件读回不等于测试通过。

Workflow 可以只用隐含阶段；显式阶段用于真正的交付边界，未完成不进入下一阶段。高级恢复用 `workflow_control` 的 `recover` 指定 `callId` 选位置；原先在外部发生的修改不会因重跑而撤销。

## 恢复与重跑

| 目标 | 操作 |
| --- | --- |
| 停止并保留进度 | `/workflows stop <id>` 或 `workflow_control` 的 `stop`。等待资源结算，不撤销文件或外部操作 |
| 继续原运行 | `workflow_control` 的 `recover`。保持 runId，重建时复用核验通过的结果；手动停止后需用户主动恢复 |
| 从头重跑 | `recover` 加 `fromStart: true`。同一运行进入新代际，旧结果保留但不再用于本次重放 |
| 另开运行 | `recover` 加 `destination: "new"` 导入可验证前缀，再加 `fromStart: true` 则不导入。另开不会隔离外部副作用 |
| 选位置 | `recover` 用 `callId` 指定阶段或有合格子会话的 Agent 节点。以实际核验的范围为准 |

如果看到「需要确认」，先查明可能重复的操作和范围；若已发出但未取得结算凭据，可能必须先核实结果，确认也不能补造凭据。不要把无法恢复当作可以另派相同任务。执行中的工作流不是编辑历史的入口。

普通会话的主 Agent 可用 `workflow_control` 的 `{"action":"recover","runId":"…"}` 请求安全续跑失败工作。只有能证明可只补未派发工作时才接受，不替用户解除手动停止。操作接纳不代表运行成功，请核对 `status`。Goal 不限制 `workflow_control`；需要人工干预时由用户直接决定怎么恢复。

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

用 `/workflows models` 编辑；它会根据 cwd 识别范围，可以保存到项目或全局文件。项目保存会写出已解析的完整映射，包括当前从全局继承的键。没有配置时，扩展按能力提示对已鉴权模型排序，并在可能时分配不同模型。

省略的 `tokenBudget` 和 `agentTimeoutMs` 使用配置的 `defaultTokenBudget` 与 `defaultAgentTimeoutMs`；未配置时不限额、不设 Agent 超时。`concurrency` 上限为 16。设置按顺序加载（后者胜出）：全局 `~/.pi/workflows/settings.json` → 仓内 `<cwd>/.pi/workflows/settings.json` → 外部项目覆盖 `~/.pi/workflows/projects/<slug>-<hash>/settings.json`。`defaultTokenBudget` 是调用前的软门限，高层的 `null` 会取消低层预算。

`~/.pi/workflows/settings.json` 里还能配：`defaultConcurrency`（默认并发上限）、`defaultAgentRetries`（默认重试次数）、`excludeSubagentTools`（不让子代理继承宿主工具）、`subagentSkillPaths`（只给子代理注入的技能目录）和 `subagentExtensionPaths`（只给子代理加载的扩展包，用来补它要的工具）。后两项只在子代理会话里加载、宿主会话看不到，再加上 agentType 自己的 `skills:` / `tools:` 允许列表，宿主装的一堆 skill 和扩展不会平摊到每个子代理身上。

无 schema 的 Agent 返回纯空白文本会报 `AGENT_EMPTY_OUTPUT`。受管运行中的超时、连接失败、空输出或取消都不能证明已开始的尝试没有副作用；`agentRetries` 不会授权自动重做。

detach 再 reattach 一次运行会保留它启动时的限额——`maxAgents`、`agentTimeoutMs`、`concurrency` 和 `agentRetries` 会延续而不是回退到默认值，`tokenBudget` 的统计在暂停期间是累计的，因此运行不能靠暂停再恢复来重置花费。

</details>

<details>
<summary><strong>存储、恢复与持久化会话</strong></summary>

扩展状态默认位于仓库之外的 `~/.pi/workflows`。`PI_CODING_AGENT_DIR` 非空时，主目录改为该配置目录下的 `workflows/`（经 `getAgentDir()`），已有文件不搬家，仓内 `<cwd>/.pi/workflows` 不变：

- 全局设置与档位：`~/.pi/workflows/settings.json` 和 `model-tiers.json`
- 项目运行、日志、锁、项目级 saved 与可选档位覆盖：`~/.pi/workflows/projects/<slug>-<hash>/`（键算法见「对外接口」）。用户级 saved：`~/.pi/workflows/saved/`
- 仓内本地 `<cwd>/.pi/workflows/settings.json` 也会被读取作为共享默认值，位置在全局设置与外部项目覆盖之间。该路径相对于传入的项目 cwd，不向上搜索父目录；缺失、损坏或非法的文件都被忽略。保存设置仍然只指向全局或外部项目覆盖，绝不写进仓内文件。

子 Agent 会话默认仅在内存中。设置 `persistAgentSessions: true` 后，完整转录可保存在项目目录的 `agent-sessions/` 下，不进入 Pi 普通会话选择器。转录可能含敏感内容。选择节点分支还要求会话、节点与当前代际检查点能对应；缺失时不能凭摘要猜测位置。关闭此选项不关闭 Workflow 记录持久化。

未打标签的 agent（既未给 `model` 也未给 `tier`）默认在存在 `model-tiers.json` 时落到 `medium` 档。设置 `inheritMainModel: true` 可改为让它们继承会话当前的主模型，因此工作流会跟随你正在使用的模型（包括中途 `/model` 切换，只影响之后启动的运行）。显式 `model`/`tier`、agentType 模型与阶段模型一概不受影响。

后台运行完成后会将完整结果持久化到项目 run 记录。可见摘要被截短时，投递会附上记录路径。`pi.events` 的 `pi-tau:lifecycle` 用 `detached` 表示运行脱离执行体（不是本地 Agent 停车）。若原因是 `recovery_confirmation`，事件携带代际和已知调用位置。

同一进程内切换会话时，符合接管条件的活动运行可转交新会话；这不是向所有会话开放历史。进程退出后不能恢复原 JavaScript 栈。重新打开会话时，先核对运行的归属、停止原因和结算状态，再决定是否可以继续。

磁盘默认以每项目 300 条终态运行为保留目标，优先淘汰最久未更新的记录。运行中、暂停或待投递的运行不计入；仍有活租约或复核失败的记录不删，所以实际条数可以更多。删除或淘汰 run 时一并处理伴生 `.log`。内存里的终态与已脱离快照各自默认保留最近 20 条；未被磁盘淘汰的较早运行仍可从 `/workflows` 或 `workflow_control list` 查到。库集成方可通过 `maxTerminalRunsInMemory` 和 `maxTerminalRunsOnDisk` 配置。

</details>

## Goal 与权限

- `/goal <目标>` 在会话里开启一个 Goal：当前状态（目标、active / paused / blocked / complete、轮次与证据/原因）以带版本快照记在会话当前分支，计划文档（`.pi/goals/<goalId>/plan.md`）看任务难易度按需写，人和模型都能随时改；模型用 `goal` 工具读它、写回它，并在验证后 `complete(evidence)` 或阻塞时 `blocked(reason)`。没有逐步审批，也没有批准记录。
- 是否调用 `workflow` 由模型自己决定：Goal 不限制它，`workflow` 也不认识 Goal。退出 Goal 不会自动停止 Workflow；仍在运行时先用 `/workflows stop <id>`。
- 权限由 `permission/rules` 的规则库决定。规则文件在 `~/.pi/permission/rules/rules.json`（全局）和 `<cwd>/.pi/permission/rules/rules.json`（项目级），形状是 `{ "rules": [...], "groups": [...] }`。一条规则匹配模型的一次工具调用（工具名，可另加路径 glob 或 bash 命令正则），给出 `allow` / `deny` / `ask`。命令行规则还可加 `match.commandOptions` 自定义归一化：`wrappers`（透明包装器前缀正则，如 `rtk\s+` / `command\s+`）、`envAssignments` / `env`（剥离前导赋值或 `env` 包装）、`stderrRedirects`（剥离 `2>/dev/null`）、`splitSegments`（按 `&&` / `||` / `;` 分段）、`splitPipes`（按引号外 `|` 拆管道段）、`includeRaw`（是否同时匹配原始命令）与 `flags`（`i` / `m` / `s`）。
- 命令行规则还可以用 `match.commandPaths` 限定**作用对象**：数组里是路径 glob，`{project}` 展开为当前项目根（例如 `["{project}/**"]`），只有当整条命令都由可解析的文件操作段组成、解析出的每个目标路径都匹配至少一个 glob 时规则才命中。当前能解析 `rm` / `rmdir` / `unlink` / `shred` / `truncate` / `chmod` / `chown` / `chgrp` 的简单调用；遇到未知命令、未知选项、变量、重定向、嵌套 shell、命令替换或解析结果不确定时一律不命中，继续交给 `ask` —— 不猜测目标范围。
- **没有规则命中时默认放行**。宿主另带一组内置规则（`src/permission/default-rules.ts`）：只对 `workflow` / `workflow_control`、联网（`web_fetch` / `web_search`、`curl` / `wget` / `ssh` 一类命令、命令里带 URL）与危险命令（旧 `dangerous-cmd-confirm` 黑名单：删除、块设备 / 分区、权限变更、提权、关机、服务 / 账户 / 防火墙变更、破坏性 git / 容器操作、`| sh`、原地修改与发布等）点 `ask`，其余放行；主会话与子代理共用这组默认规则（子代理没有询问通道，`ask` 按拒绝处理）。`worktree` 的删除/合并由工具内部独立确认，默认规则不重复点名。
- 动作的强度是 `deny` > `allow` > `ask`：写一条 `allow` 就能长期放开其中某一项，写一条 `deny` 就彻底关掉。项目级规则排在全局规则之前，同一 id 以项目为准。
- `ask` 在主会话问一句（`ctx.ui.confirm` / `ctx.ui.select`）；没有界面可问时按拒绝处理。对任意工具的 `ask`，界面会提供“本次”或“拒绝”：选“本次”只在当前会话内存里临时全批准当前被询问的工具——`bash` 是当前会话的所有 bash 命令，其他工具是该工具名下的所有调用（包括带路径条件的同类询问），不写入规则文件；显式 `deny` 仍优先拦截；换会话或重启即失效；不同工具分别批准，不互相放行。过长的 bash 命令在询问界面会截断显示并标出完整字符/行数，选择“查看详情”可翻页查看完整命令，看完返回同一询问（不会直接授权）。需要长期固定时，自己往项目 `rules.json` 写 allow 规则即可。`ask` 是主会话专属的交互动作；子代理没有询问通道，子代理命中的 `ask` 在运行期按拒绝处理（不弹交互、不默认放行）。
- `/permission`：主动设置当前会话的临时全开（不写规则文件）。`bash` 与 `tool` 是相对独立的两类：`/permission bash` 临时全开所有 bash 命令；`/permission tool <name>` 临时全开该 tool；`/permission tool` 不写工具名默认临时全开全部 tool（不含 bash，bash 需单独用 `bash` 项）。临时全开只跳过 `ask`，显式 `deny` 仍优先拦截；想放开 `deny` 必须改规则文件；`/permission status` 查看，`/permission off` 清空；会话切换/结束即失效。
- 规则可以分组：组内规则只决定单个工具怎么处理，不携带沙箱或 worktree 声明。一次调用只看得见「不属于任何组的规则」加上「它那一组的规则」——主会话自己那组叫 `main`，子代理用它被派发时选中的组（缺省用项目里第一个非 `main` 组）。
- 沙箱与 worktree 设置分属各自模块，不混入规则组或 workflow 设置：
  - 沙箱：当前会话的**临时策略**（内存状态，不落盘；会话开始/结束恢复默认），字段 `mode`（`off` / `subprocess` / `container`）、`image`、`readRootExtra`、`writeRootExtra`、`net`（`deny` / `public-http`）、`bash`（`deny` / `allow`）。默认最紧：`mode: off`、项目根只读写、`net: deny`、`bash: allow`；运行中修改对下一次调用生效。主会话是否采用沙箱由策略 `mode` 决定：`/sandbox` 无参数在 `off` ↔ `subprocess` 间切换当前会话策略，`off` 走宿主本地工具，采用后每次 `read`/`bash`/`edit`/`write`/`grep`/`find`/`ls` 按策略限根（未提供受限实现的 `powershell` 在沙箱启用时直接拒绝），`bash: deny` 拒绝 bash，`net: deny` 阻止标注 `openWorldHint` 的联网工具。子代理是否采用由 workflow 脚本在每个 `agent()` 上决定（缺省不采用；`sandbox: true` 时模式与边界取当前会话策略，`off` 按 `subprocess` 兜底）。`net` 说的是本次执行**给不给联网取数工具/是否阻止联网工具**，不是宿主级断网：真正的断网只有 `container` 后端（`--network none`）。
  - worktree：`~/.pi/worktree/settings.json`（全局）与 `<cwd>/.pi/worktree/settings.json`（项目级），形状 `{ "required": boolean }`（缺省 `false`）。`required: true` 时受管调用必须跑在拥有的 Git worktree 里。
- 保留的 worktree 归 worktree 模块自己管：建树时写一条登记记录（`.pi/worktrees/<id>.json`，带归属 runId/callId/label），调用结束留树标 `kept`、删树去记录。`worktree` 工具与 `/worktree` 只读这份登记册与当前 Git 注册。
- 只有「`kept` + 路径在密封根内且存在 + Git 注册的路径与分支仍一致」三者齐备的工作树才可删、可并；记录为 `active`（调用未结束）或只在 Git 里见过的树只展示、不可动。`merge` 把 `pi/wf/*` 分支以 `--no-ff` 并入当前检出，冲突自动 abort；合并成功不自动删树，`prune` 是独立操作。容器不归它们管：tool sandbox 容器是 sandbox 自己的生命周期。

子代理工具执行：是否采用沙箱由 workflow 脚本逐调用声明（`agent(prompt, { sandbox: true })`），缺省不采用；采用时模式/镜像/读写根/档位来自当前会话沙箱策略。装配的就是沙箱自己的工具表——宿主的 `baseTools` 与 `options.tools` 都不并入，`baseToolsOverride` 固定为空，因此不存在同名工具覆盖沙箱版本的可能；工具暴露由 workflow agent 的工具配置与边界档位决定，permission 规则不裁剪工具名，只在运行期约束已暴露工具的行为（含子代理扩展注册的工具；沙箱调用里越界或仍可嵌套调用的扩展工具会拒绝派发）；子代理只拿到暴露且边界放行的工具，模型看不到没给的。主会话则用沙箱分派工具在每次调用前按同一份会话策略构造边界。模式无效、缺 Docker 或本地镜像、挂载根不合格时，会报错而不是回到宿主直跑。各工具的实际隔离范围如下。

| 工具 | `subprocess` | `container` |
| --- | --- | --- |
| `bash` | **轻量**子进程（不是隔离边界）：env 白名单、空 `HOME`/`TMPDIR`、cwd 落在边界给出的读写根内；超时/中止/输出超限杀进程组；默认 600s 上限 | `docker create` + `docker start -a`：`--network none --pull=never --cap-drop ALL --read-only --entrypoint bash`，另带 pids / memory / cpus 上限；用 `--mount type=bind` 只挂边界给出的根（写根 rw、读根 ro；根必须已存在），写根顶层 `.git` / `.husky` / `.githooks` 叠只读；`/tmp` tmpfs（nosuid,nodev,noexec） |
| `read` / `write` / `edit` | 宿主进程内按 realpath 限根，`O_NOFOLLOW` 打开；写 / 编辑拒 `nlink>1`；写 / 编辑 / mkdir 还会拒绝路径里含 `.git` / `.husky` / `.githooks` 目录的目标（根以下任意深度，目录名大小写不敏感）；非常规文件（FIFO 等）拒 | 同 `subprocess`（这三个工具不进容器） |
| `grep` / `find` / `ls` | 宿主进程内在入口按 realpath 限定 `path` 落在边界读写根内；`grep` 还会逐行过滤敏感路径（`.env`、凭据、`.git/config`、hooks 等），避免 `--hidden` 把根内敏感内容回给模型；仍不是子进程隔离 | 同 `subprocess`（这三个工具不进容器） |

限制（要点）：
- `subprocess` **没有** OS 级文件系统 / 网络隔离：同 UID 仍可读 cwd 外路径、发起网络，只靠边界给出的读写根（realpath 校验）加 cwd / env / `HOME` 约束；退出后只清扫**同一进程组**，`setsid` / 双 fork 脱出的进程会继续活着。
- `container` 的写根是 rw 挂载，容器内写入**落在宿主磁盘上**（`package.json` scripts、`Makefile`、`.envrc`、CI 配置仍可写，根内 `.env` 在容器里可见）；只读叠加只管写根**顶层**已存在的 `.git` / `.husky` / `.githooks`，嵌套与容器内新建的不在内。根路径校验是**有限名单**，名单外的敏感目录不拦。网络一律 `none`，沙箱策略的 `net: "public-http"` 也放不开。
- 容器创建的清理与不可中断性：`docker create` 先等它结束（避免留下 `Created` 未被引用），超时 / 中止 / 输出超限按名 `docker kill` 后 inspect → `rm -f` 最多 10 秒；超时仍没删掉则放弃重试并 `console.warn`（可能残留）。创建阶段不可中断，所以 `timeout` ≠ exec 最大耗时；宿主被强杀时容器会残留。这些容器属于 sandbox 的生命周期，`/worktree` 与 `worktree` 工具只管 worktree（**勿**按 label 批量 `rm`）。
- 读写类工具是宿主进程内 realpath 限根，**不是**子进程执行：realpath 与 open 之间有竞态（`O_NOFOLLOW` 只管最后一段），读不拒硬链接。
- 容器验证需本机 Docker 和已有镜像；默认离线测试不证明容器后端可用。

隔离要求与实际能力如何区分，见[执行边界](docs/design/execution-boundary.md#隔离要求与实际实施)。

编排执行后端：环境变量 `DW_ORCHESTRATOR_SANDBOX`（`worker`｜`subprocess`｜`container`）在 `runWorkflow` 入口断言后，选定传输方式。

| 模式 | 实际行为 |
| --- | --- |
| `worker`（默认） | 宿主内 `worker_threads` + vm + 宿主 SAB |
| `subprocess` | 真 `fork(script-subprocess)` + 子进程 env allowlist 剥离；子进程内再开 Worker + **本地** SAB；跨进程预算经 IPC `sync-result` |
| `container` | `docker create` + `docker start -a -i`：`--network none --pull=never --cap-drop ALL --read-only --security-opt no-new-privileges`（另带 pids / memory / cpus 上限）+ stdout NDJSON / stderr 日志；需本机 docker 与**本地已有**镜像；缺 docker / 缺镜像 / 缺入口 → fail-closed，**不**降回 worker |

限制： SharedArrayBuffer **不能**跨进程；`agent()` RPC 仍在**宿主**执行（不是完整工具沙箱）；subprocess 仍同 UID，并和宿主共用网络命名空间；`--pull=never` 只禁止这次容器创建时的隐式 pull，不等于任意进程隔离、任意工具沙箱，也不等于已经禁掉一切 pull。正式边界见[执行边界](docs/design/execution-boundary.md)。

## 确定性与限制

工作流脚本默认在独立的 `worker_threads` Worker 里跑 Node `vm`（设置了堆内存 `resourceLimits` 和同步执行超时），不会让脚本的同步死循环直接占住主线程。`Date.now()`、`Math.random()`、无参 `new Date()`、`require`、`import`、文件系统和网络在编排脚本里都不可用；这些限制不保证并发完成顺序、Agent 输出或外部工具操作具有确定性。默认后端也不是进程级隔离或防恶意脚本的安全沙箱。可选 `DW_ORCHESTRATOR_SANDBOX=subprocess|container` 只改变**编排脚本**的后端；`agent()` 工具调用仍经宿主。工具执行是否采用由当前会话沙箱策略与 workflow 脚本逐调用声明决定；`subprocess` 是轻量约束，`container` 的写入仍会落到宿主磁盘。

Agent 结果、Store 变更和成功结算共享同一个提交点。提交失败会终止运行，不会只记警告后继续。损坏的已提交检查点、无法核验提交边界的旧 Journal 侧文件不会被当作空缓存。检查点完整不代表所有调用都能匹配，也不代表外部副作用可以安全重复。

管理器核对来源、代际、位置、指纹、边界和 Store 前置条件。通常复用已提交前缀；在可验证的同步并发窗口内，还能保留已完成的独立调用，仅补未派发的缺口。不能证明这一点时，不保证局部复用。改脚本或全局参数不属于原定义续跑；显式重跑可能扩大至整个根帧。失效决定与新代际一同提交，再次失败也不会让失效结果重新生效。详情见[检查点与恢复](docs/design/checkpoint.md)。
