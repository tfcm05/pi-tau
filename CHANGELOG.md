# Changelog

## Unreleased

### 第一性原理收敛（workflows）

**A — 删 YOLO 写面（读兼容）**
- 公开 API 移除 `setYolo` / `clearYolo` / `confirmEnableYolo` / `confirmEnableAutoCascade` 及 `YOLO_*` / `AUTO_CASCADE_*` 常量别名。
- 产品两闸仅 `setCascade` / `setDispatchPerm` / `setGates`；无头开分发权限旗改名为 `DISPATCH_PERM_HEADLESS_FLAG`（字面量不变）。
- `startPlanDispatch` 写面 issuer 收窄为 `user-approve` | `headless-auto` | `auto-dispatch`；**禁止**新发 `yolo-auto` / `cascade`。
- 落盘 capsule 的 `issuer ∈ {yolo-auto, cascade}` **仍计已批准**（`APPROVED_ISSUERS`）；**不**映射为 `headless-auto`。

