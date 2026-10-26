# `src/sealed-tool-policy/` — 可证明分发（Provable Dispatch）

子代理侧的**任务卡闸门**：与 `plan/host-policy`（只罩规划主会话）解耦。批准分发时签发
`DispatchCapsule`，每个 `agent()` 启动前密封 `TaskPolicy`，经 fail-closed 的
policy-gate 扩展在 `tool_call` 上执行。

## ToolGuard（对外一概念）

公开叙事只有一个 **ToolGuard** = **prepare** + **enforce**（见 `tool-guard.ts`）：

| 面 | 符号 | 作用 |
| --- | --- | --- |
| prepare | `prepareAgentPolicyGate` | `agent()` 前：密封、gate 断言、计划哈希复核 |
| enforce | `evaluateSealedToolCall` | Path A / Path B / surface 共用的唯一判定核 |

**运行时双挂仍武装**（不可拆一留一）：

- **Path A**：`gate-extension` → 子会话 `tool_call`
- **Path B**：`path-b` → ALS 下 wrap `customTools.execute`

tool-surface / tool-sandbox 内聚进同一叙事；sandbox 仍 opt-in，与编排
`process-sandbox` **概念硬分**（共享仅限 `sandbox-shared` 的敏感键/docker 客户端 env）。

## 做什么

| 概念 | 作用 |
| --- | --- |
| **Capsule** | 批准瞬间钉住的分发信封：`planId@rev`、脚本哈希、`scriptRev`、逐任务 `TaskPolicy` |
| **Fail-closed gate** | 缺 gate 扩展、缺密封、capsule/策略哈希漂移 → **禁止** `agent()` 启动，不降级放行 |
| **Sealed TaskPolicy** | 每 task 写盘密封；子会话 bySession 绑定，运行期复核 `contentSha256` / `policySha256` |
| **policy.denied** | 权威拒绝写入 sidecar（`<runId>.policy.jsonl`，可选本地 HMAC）；主 logs 若出现同名前缀只算 claim（log-only），不升格 |
| **scriptRev confirm** | resume / Fork 时脚本哈希相对批准时漂移 → 有 UI 则 `ui.confirm`，无 UI 则失败 |

路径 A：`subagentExtensionPaths` + policy-gate（`tool_call`）。  
Path B（P1.5）：ALS 密封时包装 WorkflowAgent → session 的 `customTools.execute`；与 Path A 共用 `evaluateSealedToolCall`（`decide.ts`）。覆盖面见下方「Path B」。  
P3/P4：工具面守卫（顶层 `beforeToolCall`、嵌套 `_beforeToolCall`、注册表未覆盖 `execute`）挡住包装面之外的工具；opt-in 工具沙箱。见下方「P3/P4」与沙箱节。

## 与 `/plan unlock` 的双轨

| 面 | 谁 | 放开什么 |
| --- | --- | --- |
| `/plan unlock` | **仅规划主会话** | 主会话 bash / 写入钩子（`session.allowPermission`） |
| TaskPolicy | **分发后的子代理** | 写进 capsule，运行期按密封策略执行；**没有** `inherit-unlock`，主会话 unlock **不会**传给子代理 |

主会话放开 ≠ 子代理放开。详见 [`../plan/README.md`](../plan/README.md)。

## 路径闸：字面量 / token 级

闸门对 bash 命令串做**静态 token** 抽取与模式匹配，**不是** bash AST / 完整 shell 求值。

**已覆盖示例：**

- 相对敏感读写：`cat .env`、`tee .env`、相对 `.ssh/…`、`$HOME`/`~/` 展开后敏感路径
- 写目标：`>` / `tee` / `cp|mv` 末参 / `dd of=`
- 未解析间接：命令里出现 `$var` / ANSI-C `$''` / `$(…)` / 反引号 → 在 worktree-only / readonly-probe 下 **deny**
- shell `-c` 包装（P1.1）：短名与绝对路径的 `bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh`（含 `env`、`-lc` / `-cl`、`--noprofile` / `--norc` 等非取值 flag）→ 整段 `-c` 进不良模式；`-c` 串内含 `$` 等 → deny
- shell `-c` 包装（P1.2）：取值 flag `-o`/`-O`/`+o`/`+O`/`--rcfile`/`--init-file`；`ash`/`ksh`/`busybox`；相对 `./bash`/`../bin/sh`；空格分隔的 `command|builtin|exec`（含 `command -p`）前缀

因此路径闸拦不住任意 bash 间接、任意 `-c`、任意 argv、任意解释器。已知仍可能 **ALLOW** 的缺口：

| 形态 | 说明 |
| --- | --- |
| shell **别名** | 例如把危险命令起别名后再 `-c`；静态闸看不到别名展开 |
| 名单外的解释器 | 未列入 `bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh` 的壳（如 `elvish`/`nushell`） |
| 无空格粘连 | 常见空格分隔的 `command bash -c` 已命中；`commandbash` 这类粘连仍属静态闸上限 |
| 纯 glob / 编码替身未落进已抽 token | 例如复杂 printf 编码，视具体串而定 |

HMAC 与 Studio 红条：**本地同权**防手滑/无钥篡改，**不是**跨信任边界证明。权威拒绝 = sidecar 且校验 `ok`；主 logs 前缀只算 `policy.denied.claim`（log-only），不点亮已校验红条。

## 文件分工

| 文件 | 职责 |
| --- | --- |
| `capsule.ts` | 签发 / 落盘 / 加载 capsule（UUID 净化、读失败抛错；目录按项目键，旧全局 `capsules/` 不读） |
| `derive.ts` | 从计划产物推导 TaskPolicy |
| `seal.ts` / `bind.ts` | 密封写盘；bySession 绑定 |
| `prepare-agent.ts` | `agent()` 前：断言 gate、密封、哈希复核；async 串联真 loader |
| `loader-probe.ts` | 宿主 `discoverAndLoadExtensions` 加载真 gate，要求 `tool_call` |
| `enforce.ts` | 纯判定：工具名 / 路径 / bash / 网络 |
| `gate-extension.ts` | 子会话 `tool_call` 钩子 |
| `journal.ts` / `hmac.ts` | denied sidecar；本地 HMAC 签验 |
| `script-rev.ts` | 脚本哈希漂移确认 |
| `path-b.ts` | Path B：`customTools.execute` 包装（ALS 才 wrap） |
| `decide.ts` | Path A/B 共用密封判定入口；`loadVerifiedSealedPolicy`（读密封并钉扎身份 + 哈希） |
| `tool-surface.ts` | P3/P4：`beforeToolCall` 守卫 + 嵌套 `_beforeToolCall` + 注册表未覆盖 `execute` 密封；`baseToolsOverride` 包装 |
| `tool-sandbox.ts` | P3：opt-in 工具沙箱（bash 子进程 / 容器；read/write/edit realpath 限根） |
| `assert.ts` / `paths.ts` / `hash.ts` / `types.ts` | 断言、gate 路径、哈希、类型 |

## Path B（P1.5）— customTools 双轨

密封（ALS）下，`WorkflowAgent` 组装完 base/options/system/structured_output 后调用
`maybeWrapToolsForActiveSeal`，再把表交给 `createAgentSession({ customTools })`。
包装后的 `execute` 走 `evaluateSealedToolCall`（与 gate-extension 同源），deny 时
emit `policy.denied` 且不调用原工具。无密封 → 不包装、不误伤无 capsule 路径。

**已覆盖：** 经 WorkflowAgent 组装并成功交给 session 的 customTools 表（含
createCodingTools 的 read/bash/…、options.tools、systemTools、structured_output）。
`sessionOptions.customTools` 不能盖掉该包装表（固定在 spread 之后）。

**未覆盖：**
- 宿主直接持有的原始 ToolDefinition 引用（包装前泄漏；非模型 / 非 `ctx.executeTool`；调用方责任）
- 任意 `execute` 入口 / 任意绕过 session customTools 的旁路

`registerTool` / 宿主 MCP / 未包装内置工具由 P3/P4 守卫挡住（见下）。

## P3/P4 — Path B 旁路守卫（`tool-surface.ts`）

1. **固定绑定：** `maybeWrapToolsForActiveSeal` 把 ALS 绑定放进包装闭包，`execute` 期优先用它；离开 ALS 或 AgentTool 没有 ctx 时不再落到「无绑定放行」。
2. **工具面守卫：** `createAgentSession` 返回后、首次 `prompt` 前，经 accessor 在 `session.agent.beforeToolCall` 最前面装守卫：调用名不在「已包装 customTools」集合里 → `block` + `policy.denied`，并尽量从已启用列表里摘掉。之后对 `agent.beforeToolCall` 的赋值只换内层 hook，摘不掉守卫。正式 AgentSession 上同时钩住 `_beforeToolCall`（嵌套 `ctx.executeTool`）并给注册表未覆盖项的 `execute` 包表面拒绝。缺 `session.agent` / 装失败 / 重复安装 / 能嵌套却钩不上 `_beforeToolCall` 或没有 `_toolRegistry` → 抛错（fail-closed）。
3. **已包装的定义：** 集合只认通过 `isPathBWrapped` 的 customTools；会话能给出注册表定义（`getToolDefinition`）时，还要求注册表里那个名字对应的定义本身带包装标记，否则剔除。会话缺该方法或该名字未注册 → **抛错（fail-closed）**；错误信息会带 `registryUnconfirmed`。
4. **会被挡住的有：** `registerTool` 注册的工具、宿主 MCP 工具、未被 customTools 覆盖的内置工具（customTools 缺 `bash` 时内置 `bash/edit/write` 仍可能 active，守卫会摘除并拒绝）。同名的 `registerTool` 不会覆盖已包装的 customTools（SDK 1.2.0–1.3.0 的注册顺序）。
5. **`baseToolsOverride`：** pi SDK 1.2.0–1.3.0 的 `createAgentSession` **不转发**该字段，等于无效；它的键**不计入**已覆盖集合，同名内置工具照样被守卫拒绝。`sealBaseToolsOverride` 只对会转发该字段的宿主工厂有意义（按 record key 固定名字并包 `execute`）；`runner` 会对「不在已包装面内」的 override 键 `console.warn`。

**限制：** 已覆盖工具的 Path B 挂在 definition.execute 链上（注册表 AgentTool 无包装标记；宿主替换 registry `execute` 时表面仍放行该名）；宿主直接持有的原始工具引用不受约束；扩展热重载若重建 `_toolRegistry` 会冲掉注册表密封层（`_beforeToolCall` 钩子仍在）；守卫只判「是否在已包装面内」，内容判定仍由 Path A/B 的 `evaluateSealedToolCall` 负责；`isSensitivePath` 是词法名单（覆盖 `.env*`、`.ssh`、`.gnupg`、`.git/config`、`.git/hooks`、`.npmrc`、`.netrc`、`.git-credentials`、`id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519` 开头的私钥名（任意后缀，只放行 `.pub`；`id_rsa_test.go` 一类也会被拒）、`.aws/credentials`），名单外的凭据文件不算敏感；这份名单对所有密封运行生效（Path A/B 的默认非沙箱路径也一样），不只是工具沙箱。

## P3 — opt-in 工具沙箱（`tool-sandbox.ts`）

`DW_TOOL_SANDBOX=subprocess|container`（别名 `process`/`fork`、`docker`；`off`/`0`/`false`/`none` 关）或 `WorkflowAgentOptions.toolSandbox`，选项优先于环境变量；未识别的值抛错，不当作 `off`。只有宿主能设，脚本不能改。经 SDK 的 `operations` 接缝接入 `createCodingTools`，不改原工具的截断与渲染语义。

**前置（任一不满足即抛错，不降级）：** 有密封绑定（仅受管 `agent()`）；`container` 需 docker CLI 且**本地已有**镜像（`--pull=never`；镜像取 `DW_TOOL_DOCKER_IMAGE`，其次 `DW_ORCHESTRATOR_DOCKER_IMAGE`，默认 `node:20-bookworm-slim`，须含 `bash`，启动前用 `bash -c true` 探一次）；容器根路径合格；`options.tools` / `systemTools` / 构造期 tools / `baseToolsOverride` 键里没有与 `read`/`bash`/`write`/`edit` 同名的工具（否则会盖掉沙箱版），也没有 `grep`/`find`/`ls`（它们在宿主上用 rg/fd/readdir 执行，没法做 realpath 限根，所以直接拒）。

**`bash`：**
- `subprocess`（轻量）：`/bin/bash -c` 起独立进程组；env 走 `buildOrchestratorChildEnv` 白名单；`HOME`/`TMPDIR` 指向一次性空目录；cwd 先 realpath，必须落在密封读写根内且不是敏感路径；执行期重新校验密封（漂移则不跑）。超时 / 中止 / 输出超 32MiB 杀整组；没给 timeout 默认 600 秒（调用方给的值不受此约束，超过 `setTimeout` 上限会被钳住）。命令 `exit` 后给 stdio 250ms 排空，再清扫**同进程组**并销毁管道。
- `container`：`docker create --rm --name dw-tool-<uuid> --label dw-tool-sandbox=<id> --network none --pull=never --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory 1g --memory-swap 1g --cpus 2 --ipc none --read-only --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m --user uid:gid --entrypoint bash <image> -c <cmd>`，创建完成后 `docker start -a <name>`。`--entrypoint bash` 让带 ENTRYPOINT 的镜像也直接执行命令；启动前的 `bash -c true` 探测用同一组关键旗标。
  - 挂载：用 `--mount type=bind`（源不存在时 docker 报错，不会像 `-v` 那样由 rootful daemon 以 root 建目录；装配期先校验根存在且是目录）；写根 rw、读根 ro；写根**顶层**已存在的 `.git` / `.husky` / `.githooks`（含 worktree `.git` 文件）叠只读；顶层 symlink 或非法路径字符 → fail-closed。嵌套与容器内新建的不在保护范围内。没有可写路径白名单。
  - 停止与清理：`docker create` 先等它结束（避免「CLI 被杀、daemon 随后才建出容器」留下 `Created` 孤儿）；超时 / 中止 / 输出超限按名 `docker kill`，exec 返回前再对该容器名做收尾（`docker container inspect` → `rm -f`，短退避重试，上限 10s；仍存在或 daemon 连不上则放弃重试、不抛，但对该容器名 `console.warn` 一次，此时可能残留容器）。
  - 创建阶段不可中断：超时 / 中止要等 `docker create` 结束才生效，`timeout` 不等于 exec 的最大耗时；create 自身上限 120 秒，超时会杀 CLI，daemon 之后仍可能建出 `Created` 孤儿。宿主进程被强杀时，运行中的容器会残留（容器内没有自带的运行时长上限）。`--label dw-tool-sandbox=<id>` 只用于观测，没有按标签的清扫。 可复制只读诊断：`docker ps -a --filter label=dw-tool-sandbox --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}'`（或 `/workflows docker-sandboxes`）；**禁止**按 label 批量删。
  - env：容器 env 只有显式 `-e`；docker CLI 进程自己拿 `PATH` 加 `DOCKER_HOST` / `DOCKER_CONFIG` / `DOCKER_CONTEXT` / `DOCKER_TLS_VERIFY` / `DOCKER_CERT_PATH` / `XDG_RUNTIME_DIR` / `HOME`（`dockerClientEnv`），这些不进容器。
  - 根路径校验，以下任一即抛错：含 `:` `,` 引号 / 换行；非绝对；精确等于 `/` `/home` `/var` `/opt` `/srv` 或 tmpdir；位于 `/etc` `/usr` `/proc` `/sys` `/run` `/var/lib` 等系统目录之下；位于 `$HOME` 下 `.ssh` `.aws` `.config` `.gnupg` 等凭据/配置目录之下；会暴露 `HOME`；根本身是 symlink。

**`read` / `write` / `edit`：** 宿主进程内 realpath 限根（读：读写根；写 / 编辑：写根），realpath 或原路径命中敏感判定即拒；写 / 编辑 / mkdir 还拒绝根以下任意深度含 `.git` / `.husky` / `.githooks` 路径段的目标（大小写不敏感；含 `.git/modules/**`；读不受此限）；打开用 `O_NOFOLLOW | O_NONBLOCK`，非常规文件（FIFO 等）拒；写 / 编辑先不截断、`fstat` 通过且 `nlink==1` 才截断写入。拒绝时 emit `policy.denied`。

**限制：**
- `subprocess` 是轻量约束（env 白名单、空 HOME/TMPDIR、cwd、超时/进程组），**不是**隔离边界：同 UID 仍可读 cwd 外路径、连网。
- 清扫只覆盖同进程组：`setsid` / `setsid -f` / 双 fork 脱离的后台进程会存活；exit 后超过 grace 才产生的后台输出会丢。
- `container` 的写根是 rw 挂载，容器内写入**落在宿主磁盘上**；只读叠加只覆盖写根**顶层** `.git`/`.husky`/`.githooks`；嵌套与容器内新建的不在其内；`package.json` scripts、`Makefile`、`.vscode`、`.envrc`、CI 配置仍可写；根内 `.env` 在容器里可见。`.git` 叠只读后，容器内 `git commit` 等写操作会失败。
- 容器根校验是**有限名单**（精确 + 前缀 + `$HOME` 下的凭据目录），不在名单里的敏感目录（`/mnt` 下的盘、`~/Documents` 等）不会被拦；根来自已密封的 TaskPolicy，这是纵深防御，不是对敏感目录的完整拦截。写根内宿主预先建的硬链接（指向根外同盘文件）在容器里可读、可写穿。`DOCKER_HOST` 指向远端 daemon 时，挂载路径按远端主机解析。
- 容器网络一律是 `none`；TaskPolicy 里写了 `public-http` / `allowlist` 也放不开（没有代理实现），实际比策略更严。不限磁盘写入量（`/tmp` tmpfs 256m 除外）。
- 容器路径的验证环境：docker 26.1.5（rootful dockerd、vfs、cgroup v2、`--iptables=false`），见 `tests/provable-dispatch-p3-live-docker.test.ts`；rootless / podman / Docker Desktop / 远端 daemon 未验证。网络只验证了「容器内没有外部网卡」。
- 读写类工具是宿主进程内限根，不是子进程执行；realpath 检查与 open 之间有目录级竞态（`O_NOFOLLOW` 只管最后一段）；读不拒 `nlink>1`（pnpm 式硬链接依赖树会误伤），硬链接可能读到同盘根外文件内容。
- 沙箱模式下保留的宿主构造期基础工具：`grep`/`find`/`ls` 直接拒绝；其它名字（非 `read`/`bash`/`write`/`edit`）仍在宿主进程内执行，只经 Path B 词法判定，symlink 可越根。
- 宿主持有的原始工具引用不在工具面守卫范围；`isSensitivePath` 是词法名单，名单外的凭据文件不拦（同第一条限制）。

## 真 host loader

`prepareAgentPolicyGate`（async）在工厂 `assertPolicyGateHandlersRegistered` **之后**，仍
`await assertPolicyGateLoadedByHostLoader`：用宿主 `discoverAndLoadExtensions` 加载磁盘上的
真 gate 路径，并要求扩展列表里该 path 挂上 `tool_call`。缺文件 / loader `errors` /
无匹配扩展 / 无 `tool_call` → `WorkflowError` fail-closed。

**已覆盖：** 受管 `agent()` 路径上「gate 文件可被宿主 loader 加载且注册 handler」。  
**未覆盖：** 带真 LLM 的完整 `agent()` 回合 / 全会话端到端；loader 探针过关 ≠ 磁盘上的 gate 源码完整可信；工厂 mock 仍作快检，**不等于**「子会话已加载」。

## 依赖

- → `infra/persistence`（runs / capsules 目录）、`infra/net/public-url`、`infra/runtime/errors`；真 host loader → `@mariozechner/pi-coding-agent` loader
- ← `workflow/agent-call`（prepare）、`plan/artefact`（签发）、`ui/navigator/studio`（只读 sidecar）
- **不**与 `plan/host-policy` 共用判定函数
