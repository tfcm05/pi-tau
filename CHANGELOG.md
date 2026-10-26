# Changelog

## Unreleased

### 第一性原理收敛（workflows）

**A — 删 YOLO 写面（读兼容）**
- 公开 API 移除 `setYolo` / `clearYolo` / `confirmEnableYolo` / `confirmEnableAutoCascade` 及 `YOLO_*` / `AUTO_CASCADE_*` 常量别名。
- 产品两闸仅 `setCascade` / `setDispatchPerm` / `setGates`；无 UI 自动分发确认旗符号改名为 `DISPATCH_PERM_HEADLESS_FLAG`（字面量不变）。
- `startPlanDispatch` 写面 issuer 收窄为 `user-approve` | `headless-auto` | `auto-dispatch`；**禁止**新发 `yolo-auto` / `cascade`。
- 落盘 capsule 的 `issuer ∈ {yolo-auto, cascade}` **仍计已批准**（`APPROVED_ISSUERS`）；**不**映射为 `headless-auto`。

**B — ToolGuard / 确认 / Snapshot / 沙箱共享**
- 对外一概念 `ToolGuard`（prepare+enforce）；Path A∪B 双挂仍武装，`evaluateSealedToolCall` 唯一判定核。
- 确认复用 `ui.confirm`（`confirmWithUi` 薄封装）；无永久 ConfirmPort。
- Snapshot 行模型 `toSnapshotLines` → display / panel 只渲染。
- `sandbox-shared`：敏感键名单与 docker 客户端 env 单处；编排/工具沙箱概念仍硬分。

**C — 减乒乓**
- `verifyPlanPin` / `verifyPlanPinHashes`：materialize 后 pin、批准再跑、prepare-agent、resume scriptRev 一律经此。
- todos / settings：同 turn 缓存，禁止无故整文件双读（可观察计数）。

**D — 命名消歧与导出收窄**
- `plan/policy` → `plan/host-policy`（主会话 bash/write）；`policy` → `sealed-tool-policy`（子代理 Provable Dispatch）。双轨保留。
- Capability contract 退出 `src/index.ts` 运行时导出；文档/生成仍走 `workflow/contract` + `docs:check`。
