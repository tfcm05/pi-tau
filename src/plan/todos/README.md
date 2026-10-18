# `src/plan/todos/` — 待办运行态

与契约 `plan.md` / `workflow.js` 解耦。进度写在 `.pi/plans/<planId>/todos.json`（v2）。

- **允许**：勾选、下一项、导出只读摘要；**自动级联分发**（须确认：回传推进 + Tasks sync 自动再批）
- **禁止（勾选/下一项）**：materialize / start* / 过滤 tasks[] / 写 HEADLESS env
- **自动级联分发 ≠ HEADLESS**：无 UI 自动批仍须 `PI_PLAN_HEADLESS_AUTO_DISPATCH=1`
- 升级：旧 v1 `yolo:true`（磁盘字段名）加载时强制关并升 v2；产品面称「自动级联分发」

入口：批准框「自动级联分发」、`/plan todos`、`/plan auto-cascade on|off`（别名 `cascade-auto` / `yolo`）、`/plan status` / `show` 只读行。

建议 `.gitignore`：`**/.pi/plans/**/todos.json`
