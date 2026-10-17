# `src/plan/todos/` — 待办运行态

与契约 `plan.md` / `workflow.js` 解耦。进度写在 `.pi/plans/<planId>/todos.json`。

- **允许**：勾选、下一项、yolo（仅推进 current）、导出只读摘要
- **禁止**：materialize / start* / 过滤 tasks[] / 写 HEADLESS env / 自动点「批准分发」

建议 `.gitignore`：`**/.pi/plans/**/todos.json`
