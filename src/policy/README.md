# `src/policy/` — 可证明分发（Provable Dispatch）

子代理侧的**任务卡闸门**：与 `plan/policy`（只罩规划主会话）解耦。批准分发时签发
`DispatchCapsule`，每个 `agent()` 启动前密封 `TaskPolicy`，经 fail-closed 的
policy-gate 扩展在 `tool_call` 上执行。

## 做什么

| 概念 | 作用 |
| --- | --- |
| **Capsule** | 批准瞬间钉住的分发信封：`planId@rev`、脚本哈希、`scriptRev`、逐任务 `TaskPolicy` |
| **Fail-closed gate** | 缺 gate 扩展、缺密封、capsule/策略哈希漂移 → **禁止** `agent()` 启动，不降级放行 |
| **Sealed TaskPolicy** | 每 task 写盘密封；子会话 bySession 绑定，运行期复核 `contentSha256` / `policySha256` |
| **policy.denied** | 权威拒绝写入 sidecar（`<runId>.policy.jsonl`，可选本地 HMAC）；主 logs 若出现同名前缀只算 claim（log-only），不升格 |
| **scriptRev confirm** | resume / Fork 时脚本哈希相对批准时漂移 → 有 UI 则 `ui.confirm`，无 UI 则失败 |

路径 A：`subagentExtensionPaths` + policy-gate（`tool_call`）。  
Path B（P1.5，已落地）：ALS 密封时包装 WorkflowAgent → session 的 `customTools.execute`；与 Path A 共用 `evaluateSealedToolCall`（`decide.ts`）。覆盖面见下方「Path B」。

## 与 `/plan unlock` 的双轨

| 面 | 谁 | 放开什么 |
| --- | --- | --- |
| `/plan unlock` | **仅规划主会话** | 主会话 bash / 写入钩子（`session.allowPermission`） |
| TaskPolicy | **分发后的子代理** | 写进 capsule，运行期按密封策略执行；**没有** `inherit-unlock`，主会话 unlock **不会**传给子代理 |

主会话放开 ≠ 子代理放开。详见 [`../plan/README.md`](../plan/README.md)。

## 路径闸：字面量 / token 级（已知上限）

闸门对 bash 命令串做**静态 token** 抽取与模式匹配，**不是** bash AST / 完整 shell 求值。

**已覆盖（P0/P1/P1.1/P1.2 对抗测钉死的字面向量）示例：**

- 相对敏感读写：`cat .env`、`tee .env`、相对 `.ssh/…`、`$HOME`/`~/` 展开后敏感路径
- 写目标：`>` / `tee` / `cp|mv` 末参 / `dd of=`
- 未解析间接：命令里出现 `$var` / ANSI-C `$''` / `$(…)` / 反引号 → 在 worktree-only / readonly-probe 下 **deny**
- shell `-c` 包装（P1.1）：短名与绝对路径的 `bash|sh|zsh|dash`（含 `env`、`-lc` / `-cl`、`--noprofile` / `--norc` 等非取值 flag）→ 整段 `-c` 进不良模式；`-c` 串内含 `$` 等 → deny
- shell `-c` 包装（P1.2）：取值 flag `-o`/`-O`/`+o`/`+O`/`--rcfile`/`--init-file`；`ash`/`ksh`/`busybox`；相对 `./bash`/`../bin/sh`；空格分隔的 `command|builtin|exec`（含 `command -p`）前缀

因此路径闸不能理解成「任意 bash 间接 / 任意 `-c` / 任意 argv / 任意解释器都已证明」。已知仍可能 **ALLOW** 的缝（accepted defer）：

| 形态 | 说明 |
| --- | --- |
| shell **别名** | 例如把危险命令起别名后再 `-c`；静态闸看不到别名展开 |
| 名单外的解释器 | 如 `mksh` / `yash`（未列入 `bash|sh|zsh|dash|ash|ksh`） |
| 无空格粘连 | 常见空格分隔的 `command bash -c` 已命中；`commandbash` 这类粘连仍属静态闸上限 |
| 纯 glob / 编码替身未落进已抽 token | 例如复杂 printf 编码，视具体串而定 |

HMAC 与 Studio 红条：**本地同权**防手滑/无钥篡改，**不是**跨信任边界证明。权威拒绝 = sidecar 且校验 `ok`；主 logs 前缀只算 `policy.denied.claim`（log-only），不点亮已校验红条。

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `capsule.ts` | 签发 / 落盘 / 加载 capsule（UUID 净化、读失败抛错） |
| `derive.ts` | 从计划产物推导 TaskPolicy |
| `seal.ts` / `bind.ts` | 密封写盘；bySession 绑定 |
| `prepare-agent.ts` | `agent()` 前：断言 gate、密封、哈希复核；async 串联真 loader |
| `loader-probe.ts` | E2：宿主 `discoverAndLoadExtensions` 加载真 gate，要求 `tool_call` |
| `enforce.ts` | 纯判定：工具名 / 路径 / bash / 网络 |
| `gate-extension.ts` | 子会话 `tool_call` 钩子 |
| `journal.ts` / `hmac.ts` | denied sidecar；本地 HMAC 签验 |
| `script-rev.ts` | 脚本哈希漂移确认 |
| `path-b.ts` | Path B：`customTools.execute` 包装（ALS 才 wrap） |
| `decide.ts` | Path A/B 共用密封判定入口 |
| `assert.ts` / `paths.ts` / `hash.ts` / `types.ts` | 断言、gate 路径、哈希、类型 |

## Path B（P1.5）— customTools 双轨

密封（ALS）下，`WorkflowAgent` 组装完 base/options/system/structured_output 后调用
`maybeWrapToolsForActiveSeal`，再把表交给 `createAgentSession({ customTools })`。
包装后的 `execute` 走 `evaluateSealedToolCall`（与 gate-extension 同源），deny 时
emit `policy.denied` 且不调用原工具。无密封 → 不包装、不误伤无 capsule 路径。

**已覆盖：** 经 WorkflowAgent 组装并成功交给 session 的 customTools 表（含
createCodingTools 的 read/bash/…、options.tools、systemTools、structured_output）。
`sessionOptions.customTools` 不能盖掉该包装表（钉在 spread 之后）。

**未覆盖（勿理解为已证明）：**
- 仅经扩展 `registerTool`、未进本包 customTools 的工具（仍只靠 Path A）
- 宿主 MCP / `baseToolsOverride` 若未进本包列表
- 包装前泄漏的原始 `ToolDefinition` 引用（调用方责任）
- 任意 `execute` 入口 / 任意绕过 session customTools 的旁路

## E2 — 真 host loader

`prepareAgentPolicyGate`（async）在工厂 `assertPolicyGateHandlersRegistered` **之后**，仍
`await assertPolicyGateLoadedByHostLoader`：用宿主 `discoverAndLoadExtensions` 加载磁盘上的
真 gate 路径，并要求扩展列表里该 path 挂上 `tool_call`。缺文件 / loader `errors` /
无匹配扩展 / 无 `tool_call` → `WorkflowError` fail-closed。

**已覆盖：** 受管 `agent()` 路径上「gate 文件可被宿主 loader 加载且注册 handler」。  
**未覆盖（勿理解为已证明）：** 带真 LLM 的完整 `agent()` 回合 / 全会话 E2E；loader 探针过关 ≠ 磁盘上的 gate 源码完整可信（供应链另论）；工厂 mock 仍作快检，**不等于**「子会话已加载」。

## 依赖

- → `infra/persistence`（runs 目录）、`infra/net/public-url`、`infra/runtime/errors`；E2 → `@mariozechner/pi-coding-agent` loader
- ← `workflow/agent-call`（prepare）、`plan/artefact`（签发）、`ui/navigator/studio`（只读 sidecar）
- **不**与 `plan/policy` 共用判定函数
