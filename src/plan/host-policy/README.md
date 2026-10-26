# `src/plan/host-policy/` — 规划模式权限判定

规划模式的两道权限闸门的**纯判定函数**：不注册钩子、不持状态；实际阻断
发生在 `../session/register.js` 的 `tool_call` 钩子里
（`session.allowPermission` / `/plan unlock` 为真时整体跳过）。

这与顶层 [`../../sealed-tool-policy/`](../../sealed-tool-policy/README.md)（Provable Dispatch / 子代理 TaskPolicy）
**不是同一套判定**；unlock 只影响本目录钩子覆盖的主会话。

## 文件分工

| 文件 | 职责 |
|---|---|
| `bash.ts` | `isSafeCommand` 默认拒绝：先剥包装，再拆分段；每段须不匹配破坏性模式且命中 SAFE。`curl`/`wget` 额外走 `planNetworkFetchAllowed`：目标须为公网 `http`/`https` 字面量（与 `infra/net/public-url` 对齐），拒绝 `file://`、localhost、私网/链路本地/CGNAT/ULA 字面 IP；**不做 DNS**（钩子是同步的）。`isBashLikeTool` 识别 bash 类工具名 |
| `write.ts` | `isWriteTool` 识别写类工具；`isPlanningArtefactPath` 只放行规划产物：`.pi/agents/*.md`、`~/.pi/agent/agents/*.md`、已存脚本 `*.json`、`.pi/plans/<id>/plan.md` / `workflow.js` / `todos.json`（拒平铺） |

## 判定流程

```text
tool_call 钩子（session/register.ts；allowPermission 时整体跳过）
   │
   ├─ bash 类工具？──▶ isSafeCommand
   │     剥包装 → 引号外拆分段 → 每段：命中 SAFE_PATTERNS 且不碰
   │     DESTRUCTIVE_PATTERNS？子命令 $(…) 递归同规 ──▶ 否则阻断
   │
   └─ 写类工具？──▶ isPlanningArtefactPath
         仅放行 .pi/agents/*.md、~/.pi/agent/agents/*.md、
         已存脚本 *.json、.pi/plans/<id>/plan.md|workflow.js|todos.json ──▶ 否则阻断
```

`DESTRUCTIVE_PATTERNS` 的后半段是「SAFE 会放行、但选项会写盘或执行」的补丁：
`curl -o/-O/-d/-T/-F`、`find -delete/-exec/-ok`、`sed -i`、`awk system()`。
改白名单时记得同步检查这些补丁，以及 `planNetworkFetchAllowed`。

主机名若解析到私网，规划 bash **拦不住**（无 DNS）。需要带 DNS 的抓取用
研究工作流的 `web_fetch` / `web_search`，或对本会话 `/plan unlock on`。

## 对外接口与依赖

经 `plan/index.ts` 汇总导出（`src/index.ts` 再导出）：`isSafeCommand`、
`isPlanningArtefactPath`。`isBashLikeTool`/`isWriteTool` 供 `session/` 直达。

- → `infra/persistence/paths.js`（产物路径判定）、`infra/net/public-url.js`（curl/wget 公网字面量）
- ← `../session/register.js`、`plan/index.js`
