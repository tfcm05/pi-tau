# `tests/` — 冒烟测试

仓库原来有一整套 `tsx --test` 测试（25+ 文件），在 fork 裁剪那次随 `tests/` 一起删除，之后没有测试网。
现在用 **零依赖** 方式重新起步：Node 22.18+ 自带 TS 类型擦除，`harness/ts-js-resolve.mjs`
只补一件 Node 不做的事——把 nodenext 约定下的 `./x.js` 说明符改写到实际存在的 `./x.ts`。

```bash
```bash
npm run test:unit   # node --experimental-transform-types --import ./tests/harness/ts-js-resolve.mjs --test "tests/**/*.test.ts"
```

必须带 `--experimental-transform-types`：Node 默认的 strip-only 模式不处理 TS `enum`
（`workflow/contract/capabilities.ts`、`infra/runtime/errors.ts` 在用），只擦类型会直接报
`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。

## 约束（重要）

- 测试直读 `src/`，所以**只能覆盖不触发 SDK 值导入的模块**。`@earendil-works/pi-coding-agent`
  的类型导入会被擦除，无碍；但一旦某个 `import` 在运行时真的拉进 SDK，Node 会经
  `pi-coding-agent → @earendil-works/pi-server`（本机未安装）报 `ERR_MODULE_NOT_FOUND`。
  整包 `dist/workflow.js` 因此不可用于测试——它必然携带 SDK 值导入。
- 要测带 SDK 依赖的层（agents/commands/ui），需要先装回 `tsx` 与缺失的 pi 包，属于另一个决定。

## 现有覆盖

| 文件 | 覆盖对象 | 锁住的契约 |
| --- | --- | --- |
| `manager-registry.test.ts` | `src/manager/registry.ts` | `isCurrent()` 只认同对象（被 `resume()` 取代的旧执行立即失效）；`markTerminal()` 按 FIFO 驱逐超限终端条目、且绝不驱逐排队后又恢复成 `running` 的条目；执行 promise 表按对象键控、条目删除后仍可取回（`pause`/`resume` 等结算依赖） |
| `workflow-quality.test.ts` | `src/workflow/quality.ts` | 六个内置质量 helper 的语义：verify 默认 2 位评审、容量申请与实际扇出同源、无有效投票时弃权为 false；judgePanel 稀疏候选不占槽、平分按输入下标稳定打破、judges 缺省 3；loopUntilDry 跨轮去重、连续空轮停止、**预算/限额耗尽时返回部分结果而其他错误照原样上抛**；retry / gate 的早退与 attempt 计数（thunk 拿 0 基下标、事件上报 1 基）、gate 把 feedback 喂给下一次；`throwIfAborted` 在各入口生效 |
| `infra-settings.test.ts` | `src/infra/persistence/settings.ts` | 三级合并顺序（全局 → 仓内本地 → 外部项目覆盖，后者胜出）；仓内文件缺失/损坏/形状不对均归零且不影响其余层级；未知键与越界值经 `normalizeSettings` 丢弃；高层的 `null` 能取消低层预算；**仓内文件永不成为保存目的地**（`scope=project` 与 `saveWorkflowSettingsForCwd` 都绕开它） |

`*-live-docker.test.ts` 用真 docker 跑容器路径（工具沙箱 / 编排沙箱）；没有 docker 或本地镜像（`DW_LIVE_DOCKER_IMAGE`，缺省 `node:20-bookworm-slim`，不会 pull）时对应用例自动 skip。每个文件给镜像打本进程专属别名，并行跑也不会互相看到对方的容器。
