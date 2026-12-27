# 系统总体规范

## 定位与边界

pi-tau 是 Pi 的扩展：把工作委派给子 Agent，并为这些受管执行设定边界。上层用受约束的 JavaScript（`workflow`）或目标陈述加可选计划文档（Goal）把多个 Agent 的工作组织成一次可控制、可观察、可重建的运行，底层由 `permission`、`sandbox`、`worktree` 决定它们能读写什么、能否联网、在哪个工作目录执行；其价值不只在并行调用，还在于能区分**做过什么、能复用什么、继续做有什么风险**。普通 Pi Agent Session 保存一段对话，不拥有跨调用的调度、结算和结果复用语义。本系统复用 Pi 的 Session、模型和工具能力，不替代宿主。与静态 DAG 引擎不同，调用拓扑可以在执行中产生；与一次性多 Agent 扇出不同，任务可跨执行体保留身份、历史和授权边界。

适用负载是本地的多步编码、调查、评审、比较与综合。设计目标包括：表达动态协作；显式传播失败；控制执行和消耗；给出有证据的复用、恢复与拒绝；使授权、隔离和诊断可核查。单机记录和进程协调足以支撑这些目标；系统不是分布式调度器、数据库服务、通用依赖分析器或外部事务管理器，不要求预先声明完整拓扑，不保证 Provider 可用、模型确定性、任意程序的最小重执行或外部操作恰好一次。

| 参与者 | 权限与责任 |
|---|---|
| 用户 | 授权任务及执行范围，选择控制操作；决定是否接受已披露的重复副作用风险 |
| 工作流作者 | 把业务成功条件、依赖和可容忍的失败写入脚本；不能用代码授予权限 |
| Goal | 一条目标陈述、最小当前状态与受限自动推进：模型决定下一步（按任务难易度维护一份可改的计划文档，可自行决定是否委派 Workflow），按证据 complete 或带原因 blocked；中断、错误、无进展或达到自动回合上限即暂停 |
| 工作流脚本 | 组织控制流、调用和数据；经受管 API 请求能力，不直接操作宿主资源 |
| 工作流运行时 | 解释脚本、执行调度和保护提交；维护身份、所有权、失败、资源与恢复契约 |
| Pi 宿主 | 提供 Session、模型/工具注册、宿主事件及前端；宿主和受信扩展属于信任边界内 |
| Agent | 在分配的 Session 与工具范围内执行任务；输出不是授权、提交证明或成功证明 |
| Provider | 执行推理并报告可得的错误及用量；其可用性、计费与远端状态由 Provider 决定 |
| 外部工具 | 执行真实操作；副作用、幂等与终止能力须由具体工具或执行环境证明 |
| 持久化与适配层 | 前者按提交协议保存事实；后者传递操作意图、结果和展示投影，不决定生命周期 |

## 领域模型

[术语表](../i18n/glossary.md)定义名词和动词。本节定义它们如何组成系统；身份与状态的精确规则见[执行规范](execution.md)。

```text
Workflow 定义与输入 ──实例化──> Run ──历次执行──> Execution
Run + Frame 路径 + 帧内位置 ──标识──> Call；Execution ──执行/重放──> Call
Execution 内的 Call ──可有多次──> Attempt ──借助──> Agent Session
Call 的提交 ──形成──> Checkpoint (Journal 条目 + Store 变更)
Run 持有失效记录；Execution 持 Lease；Attempt 使用已授权的工具与受管资源
```

| 对象 | 生命周期与所有权 | 持久化与接口边界 |
|---|---|---|
| Workflow / Run | 定义可先保存或直接提交；Run 从接纳至删除，可跨宿主进程和执行体保留；运行历史受会话可见范围约束 | 保存定义引用或受管副本及输入；`runId` 是用户可引用的身份 |
| Execution / Frame | 执行体持有脚本和控制；帧是一次根脚本或嵌套脚本的调用空间，不是另一个独立 Run | 记录代际与必要帧位置；控制器和栈不落盘；可报告代际和帧级调用位置 |
| Call / Attempt | Call 跨代际可匹配；实际推理由代际内的 Attempt 执行 | 可靠调用事实和结算所需尝试标识落盘；不承诺完整的尝试事件历史 |
| Agent / Session | Agent 执行分配的任务，Pi 管理 Session；运行时只在经过验证时继承其上下文 | 保存受管引用，不将 Session 或聊天文本当作调用状态、授权或缓存 |
| Store / Journal / Checkpoint / Invalidation | Store 属于 Run 的逻辑数据空间，由执行体提供受控视图；Journal 保存成功提交，失效记录限制复用 | 恢复依据是有提交证明的结果及变更；通过子 Agent 工具读写，不向编排脚本直接公开 Store API |
| Lease / Worktree | Lease 属于有效执行所有者；Worktree 由受管工作区分配与清理机制拥有 | 保存最少的归属和残留证据；公开状态与清理操作，不公开锁协议 |
| 规则组 | 规则组是授权的唯一来源；组内规则决定工具调用的放行、拒绝或询问（可再按路径或命令模式收窄），不携带沙箱或 worktree 声明 | 没有独立的绑定或签发对象；签名及内部钩子不是脚本 API |
| Host Gate | 由宿主验证候选结果 | 验证证据参与检查点提交，不能代替授权或隔离 |

## 编程模型

脚本从显式输入执行普通 JavaScript 控制流，通过受限 API 调用 Agent、执行嵌套 Workflow、声明可选阶段和返回结果。Agent 可经获准的工具访问 Store。它可以根据中间结果生成任务、循环与选择分支；解析只负责语法、能力及元数据，不要求提前列出全部调用。顺序等待建立因果顺序；`parallel()` 和 `pipeline()` 描述有界调度，不隐含任意任务之间相互独立。跨缺口复用需要额外证据，具体规则见[检查点规范](checkpoint.md)。

脚本以正常返回表达编排完成；运行时还必须确认所辖调用已结算且应提交的结果已提交，才能发布成功。Agent 返回值是数据而非错误通道。不使用命名阶段时，作者可捕获调用级异常或显式收集部分失败，再决定业务是否成功；显式阶段有独立的[完成条件](failure.md#1-调用与并发传播)；不能吞掉运行时已经生效的终止决定。脚本不直接取得文件系统、网络、凭证或宿主进程接口。对外部世界的观测须通过受管能力，并受其恢复与授权条件约束。重放的是受管调用，不是任意 JavaScript 栈、计时、外部输入或文件内容。

## 能力分工与逻辑架构

| 归属 | 持有的能力及理由 |
|---|---|
| 定义与编排 | 脚本、内置模式、命名保存、嵌套调用、阶段边界及编排辅助。内置和保存是定义来源；Goal 只维护当前目标状态与普通计划文档，在宿主 settle 边界请求续跑，不签发授权，也不是独立执行引擎 |
| 执行与资源 | 调度、Call、Attempt、Session、模型路由、并发、预算和资源占用；Agent 和工具通过宿主桥执行，脚本不拥有它们 |
| 生命周期与失败 | Manager 管理执行所有权和操作；错误处理区分失败事实与规则拒绝；配额自动恢复提交同一个重建操作，不是另一套调度系统 |
| 持久化与重放 | Run、调用事实、结果验证、检查点及失效共同支持重建；Store 服务于受管数据交换，不是数据库服务 |
| 执行边界 | 授权、隔离和工作区共同约束实际执行；各自的保证不能互相代替，详见[执行边界](execution-boundary.md) |
| 宿主与用户适配 | Pi 事件、TUI、Slash Command、Agent Tool、后台投递和残留盘点；不建立各自的接管、重跑或结算规则 |
| 可观测性与使用支持 | 配置、日志、诊断、历史、Skill 和示例；展示和说明不拥有执行事实，也不扩大能力 |

控制沿「适配入口 → 生命周期决定 → 执行体 → Agent/工具或受管重放」传递；执行向记录提交事实，再向入口发布状态和结果。执行体通过受限消息边界请求宿主操作；宿主核验身份、权限与资源后执行并返回有类型的结果。记录层不会反向调用执行体，展示层不能作为提交先决条件；投递可异步重试，但不得触发第二次任意工具执行。配置由宿主解析：定义冻结的执行参数须可重建；凭证、撤销、隔离能力等必须重新读取，脚本只可选择授权范围内的参数。日志和渲染配置不改变运行事实，影响调用语义的配置进入匹配判据。

### 权威与修改责任

| 状态 | 权威及写入者 | 恢复与展示 |
|---|---|---|
| Run 身份、代际、状态及控制原因 | Run 记录；Manager 在所有权保护下提交 | 只叠加同一代际的活动进度，不能以缓存快照代替已提交事实 |
| 执行体、槽位和取消 | 本进程拥有者及 Lease；受管资源绑定所有者 | 进程退出后不可恢复原栈；残留不能被假定已释放 |
| Call 存在、已接纳及结算 | 可靠调用记录；宿主在开始外部工作前记录 | 未分发的展示行不是调用证据 |
| Journal、Store、有效性 | 提交记录、经验证的 Store 视图和失效判据；执行拥有者提交 | 从已提交变更重建；不存在成功条目不等于未开始 |
| Session 与授权 | Pi Session；宿主按规则组解析出当前边界 | 只继承可证明可用的上下文；权限不从历史对话或缓存推断 |
| 配额等待与恢复计划 | 绑定代际的持久原因、条件与预算；Manager 仲裁变更 | 定时器只是可重建投影，不持有执行权 |
| 用量与成本 | 归属明确的已记录增量及其质量标记；用量结算入口去重 | 统计跨代际；未知与估算必须显式表示 |

## 资源、观测与接口原则

并发槽位限制同时占用的工作，调用上限限制一个执行体内的逻辑调用数（含重放）；Attempt 上限按 Call 的本次实时执行计算，自动恢复预算受 Run 及其等待周期约束。Run 的用量账跨代际累计。暂停、结算、Lease 和 Worktree 的占用及释放见[执行规范](execution.md)。预算控制的是基于可知信息的准入、预留和停止，不是 Provider 发票、任意外部开销或并行在途推理的绝对上限。

状态接口须能区分活动调用、当前代际、结束与控制原因、尝试/恢复计数和条件、结果来源及失效原因、可用的资源与用量，以及历史事实是否可核验。面板、日志、诊断和渲染快照是投影；日志前缀不是规则拒绝或生命周期证据。输出应限制长度、标注来源并按目的最小披露，防止凭证及敏感上下文被无必要传播。

[接口规范](interfaces.md)定义三层边界：脚本 API 只提供编排能力；Manager 对操作及其结果负责；TUI、Slash Command、Agent Tool 负责操作意图、确认与结果呈现，不替 Manager 判断成功。Skill 说明可用的宿主契约，不定义运行时政策。

## 保证与限制

| 性质 | 条件与保证边界 |
|---|---|
| 匹配与确定性 | 同一输入、可观测前缀和授权环境允许核验调用匹配；不保证模型、调度完成顺序、外部文件或网络结果确定 |
| 一致性与持久化 | 可验证的提交边界下，已发布结果及其 Store 变更一致可见；进程崩溃不把未提交事实当成功，不承诺断电级耐久或受损介质恢复 |
| 所有权 | 合作进程经同一所有权边界提交；Lease 或进程内身份单独存在不足以隔离陈旧写入；不防受信宿主权限下的恶意篡改 |
| 恢复 | 仅重放已提交、仍有效且匹配的结果；能重建执行体不表示能恢复外部世界或自动重做有副作用的工作 |
| 授权与隔离 | 在受信宿主、可核验、被完整中介且未漂移的执行面内约束授权；隔离能力取决于后端与配置。Worktree 和 Host Gate 不提供事务回滚 |
| 资源 | 对可控准入和已知/估算用量施加有界控制；对仍在途或无法观察的工作不保证精确成本及即刻停止 |

## 系统级不变量

本表定义全局不变量，并链接可复现的本地反例。证据只覆盖所测路径，不构成完整安全认证；进程强杀测试也不证明断电持久性。

| 编号 | 必须成立 | 验证依据与本地证据 |
|---|---|---|
| I1 | 同一 Run 的执行代际单调且唯一；Call 的帧和位置不因执行重建混淆 | [执行身份](../../tests/unit/workflow/execution-identity.test.ts)：原地控制不换代，重建先提交代际再派发；[调用事实](../../tests/unit/workflow/call-facts.test.ts)：并发及嵌套的失败调用仍可按帧定位。 |
| I2 | 单个 Run 至多一个可提交当前执行状态的拥有者，所有权校验与提交不可分割 | [执行身份](../../tests/unit/workflow/execution-identity.test.ts)：子进程在记录头替换前后被强杀，接管后旧令牌不能写入或释放新租约。 |
| I3 | 未处理失败不会作为成功结果交付；控制信号不能覆盖原始失败 | [失败契约](../../tests/unit/workflow/workflow-failure-contract.test.ts)：兄弟取消保留首个失败，脚本捕获持久化故障不能产生成功；[结算](../../tests/unit/workflow/workflow-settle.test.ts)：中止不交付成功。 |
| I4 | 检查点结果和 Store 变更同属一次提交；未提交不参与重放 | [检查点提交](../../tests/unit/workflow/checkpoint-commit.test.ts)：注入写失败、Store 冲突与负载损坏；[执行身份](../../tests/unit/workflow/execution-identity.test.ts)：已提交未发布时强杀，恢复只重放已提交结果与 Store 变更。 |
| I5 | 失效对旧来源单调生效，不吞掉新的匹配提交；重放不改变来源 | [检查点失效](../../tests/unit/workflow/checkpoint-invalidation.test.ts)：切点提交前后强杀、多次切点与缩短轨迹；[同源分支](../../tests/unit/workflow/replay-from-run.test.ts)：固定来源不随源 Run 重跑而变化。 |
| I6 | 无法证明外部副作用安全时不自动再次执行 | [执行身份](../../tests/unit/workflow/execution-identity.test.ts)覆盖进程退出前后的开始事实；[重执行准入](../../tests/unit/workflow/reexecution-admission.test.ts)验证未知后缀须确认、重放不执行 Host Gate。 |
| I7 | 已确认用量不因重放重复计入，也不因换代或取消静默丢弃 | [Attempt 用量](../../tests/unit/workflow/attempt-usage.test.ts)：迟到回执只入账一次，写失败或未知用量标为不完整；[重执行准入](../../tests/unit/workflow/reexecution-admission.test.ts)：多次配额恢复不重置累计、不重复计费。 |
| I8 | 同一合法请求由同一操作契约裁决；预检不会被误报为已执行 | [生命周期操作](../../tests/unit/workflow/lifecycle-operations.test.ts)：确认仅绑定本次操作与原状态；[工具入口](../../tests/unit/workflow/workflow-control-tool.test.ts)检查操作结果和确认语义。 |
| I9 | 启动、重试、重放及重建不隐式扩大授权或降低所需隔离 | [规则库](../../tests/unit/permission/permission-rules-group.test.ts)、[规则钩子](../../tests/unit/permission/permission-rule-gate.test.ts)：`deny` > `allow` > `ask`、没命中即放行、`ask` 在没有询问通道时按拒绝；[沙箱边界](../../tests/system/provable-dispatch-sandbox-live-docker.test.ts)：读写根、敏感路径与容器挂载在派发时确定并生效；[会话](../../tests/unit/workflow/resume-prompt-override.test.ts)、[发布来源](../../tests/unit/workflow/saved-publication-source.test.ts)覆盖各自的复核。真实容器与模型路径另行验证。 |
| I10 | 可追溯地识别一次重建、结果来源、失效和控制/失败原因 | [运行记录](../../tests/unit/workflow/infra-run-record-store.test.ts)、[检查点失效](../../tests/unit/workflow/checkpoint-invalidation.test.ts)与[同源分支](../../tests/unit/workflow/replay-from-run.test.ts)验证事实和结果来源可追溯，不靠普通日志推断。 |
| I11 | 运行不依赖调用拓扑的静态完备性 | [调用事实](../../tests/unit/workflow/call-facts.test.ts)：按实际派发记录并发和嵌套帧；[检查点失效](../../tests/unit/workflow/checkpoint-invalidation.test.ts)：新轨迹不进入原后缀时，仍保留有效前缀并失效旧后缀。 |
| I12 | 失效执行的迟到回调不得改变新执行或释放新资源；只可按独立规则结算既有用量 | [执行身份](../../tests/unit/workflow/execution-identity.test.ts)验证旧所有权不能再写入或释放；[重执行准入](../../tests/unit/workflow/reexecution-admission.test.ts)与[Attempt 用量](../../tests/unit/workflow/attempt-usage.test.ts)区分迟到结果与旧 Attempt 的独立用量结算。 |
| I13 | 终止需完成必要结算或隔离未确认的资源，不能把未停止工作当成空槽或安全工作区 | [重执行准入](../../tests/unit/workflow/reexecution-admission.test.ts)：Runner 尚活跃时保留租约；[登记册](../../tests/unit/worktree/worktree-registry.test.ts)与[盘点/清理/合并](../../tests/unit/worktree/worktree-inventory.test.ts)：归属只认登记册与 Git 注册，确认后目标漂移被拒。真实容器清理另行验证。 |
| I14 | 关键执行事实不可读或不可提交时显式失败或拒绝，不发布未经证明的成功 | [检查点提交](../../tests/unit/workflow/checkpoint-commit.test.ts)覆盖截断、旧备份和不可持久化的结果；[执行身份](../../tests/unit/workflow/execution-identity.test.ts)覆盖头丢失与终态提交故障。 |
| I15 | 重试和自动恢复有清晰上限及失效条件；停止、代际或授权变化可使旧计划失效 | [配额调度](../../tests/unit/workflow/usage-limit-scheduler.test.ts)验证提前唤醒和上限；[重执行准入](../../tests/unit/workflow/reexecution-admission.test.ts)验证过期代际、停止、缺失原边界及两个 Manager 竞争同一票据。 |

环境级证据单独记录。[编排容器](../../tests/system/provable-dispatch-orchestrator-live-docker.test.ts)与[工具容器](../../tests/system/provable-dispatch-sandbox-live-docker.test.ts)需要可用的 Docker 和本地测试镜像（默认 `node:20-bookworm-slim`，可用 `DW_ORCHESTRATOR_DOCKER_IMAGE` 指定，测试不会自动拉取）。条件具备后运行 `npm run build && npm run test:system`；缺 Docker、缺镜像或缺 `dist/` 入口的用例自动跳过。跳过不计为验证通过。

## 演进

子系统契约不得弱化上表。变更需明确用户可见语义、兼容区间和可重复验证的反例。持久化格式须可识别并可迁移；仅在能证明语义等价时归一化旧数据，无法解释的数据不得为执行、授权或复用提供正面证据。公共接口的兼容适配必须汇入同一判定，不保留能绕过安全或执行规则的旧路径。开发记录不定义系统行为。
