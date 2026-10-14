# `src/plan/policy/` — 规划模式权限判定

规划模式的两道权限闸门的**纯判定函数**：不注册钩子、不持状态；真正的阻断
发生在 `../session/register.js` 的 `tool_call` 钩子里
（`session.allowPermission` 为真时整体跳过）。

## 文件分工

| 文件 | 职责 |
|---|---|
| `bash.ts` | `isSafeCommand` 默认拒绝：先剥 `rtk` / `command` / `nice` / `nohup` / `time` / 前导 `VAR=val` 包装，再在引号外拆 `;` `&&` `\|\|` `&` `\|` 与换行，每段须**不匹配** `DESTRUCTIVE_PATTERNS` 且**命中** `SAFE_PATTERNS`；`$(…)` 与反引号当子命令递归判定；`>` `>>` 由 `hasUnquotedRedirect` 只扫引号外，免误伤 `git log --format='%>'`。`isBashLikeTool` 识别 bash 类工具名 |
| `write.ts` | `isWriteTool` 识别写类工具；`isPlanningArtefactPath` 只放行规划产物：`.pi/agents/*.md`、`~/.pi/agent/agents/*.md`、已存脚本 `*.json`、`.pi/plans/*.md` |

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
         已存脚本 *.json、.pi/plans/*.md ──▶ 否则阻断
```

`DESTRUCTIVE_PATTERNS` 的后半段是「`SAFE_PATTERNS` 会放行、但选项会写盘或
执行任意命令」的补丁：`curl -o/-O/-d/-T/-F`、`find -delete/-exec/-ok`、
`sed -i`、`awk system()`。改白名单时记得同步检查这些补丁项。

## 对外接口与依赖

经 `plan/index.ts` 汇总导出（`src/index.ts` 再导出）：`isSafeCommand`、
`isPlanningArtefactPath`。`isBashLikeTool`/`isWriteTool` 供 `session/` 直达。

- → `infra/persistence/paths.js`（产物路径判定）
- ← `../session/register.js`、`plan/index.js`
