# `src/plan/todos/` — 规划待办运行态

与契约 `plan.md` / `workflow.js` 解耦；不进 `contentSha`。

- **允许**：勾选、下一项、导出只读摘要
- **两闸只读展示**：级联 · 分发权限（开启仅批准框或 slash，面板禁止一键开闸）
- **禁止**：勾选 / 下一项触发 materialize / start
- **级联 ≠ 分发权限**：级联=多轮续跑；分发权限=级联之上才允许 Tasks sync 静默再批
- **两闸 ≠ HEADLESS**：无 UI 自动批仍须 `PI_PLAN_HEADLESS_AUTO_DISPATCH=1`
- 升级：`todos.json` v3；v1（无论 yolo）→ 两闸 false；仅 v2 `yolo:true` → 两闸均 true；写路径停写 yolo；未知版本拒载

入口：批准框「开启级联」/「允许自动分发」/「开启级联并允许自动分发」、`/plan cascade`、`/plan dispatch-perm`、`/plan auto-cascade`（联开别名）；`/plan show` 含待办清单，`/plan status` 含两闸行。
