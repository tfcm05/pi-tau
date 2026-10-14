# `src/workflow/contract/` — 能力契约

工作流能力清单的**唯一真源**：声明「脚本在沙箱里能看见什么、约束是什么」，并由此派生运行时绑定组装、宿主 RPC 白名单、漂移诊断与生成参考文档。机制（类型/校验/冻结/诊断）与数据（清单字面量）分文件，改数据的提交不在机制代码里穿行。

## 文件分工

| 文件 | 行数 | 职责 |
|---|---|---|
| `capabilities.ts` | 61 | 分类学 enum：`CapabilityClassification`/`CapabilitySupport`/`DiscoveryPlacement`/`CapabilityOrigin`/`RuntimeTransport`/`DiagnosticSeverity`（TS enum，Node strip-only 不能直接加载） |
| `definition.ts` | 557 | 权威清单数据 `WORKFLOW_CAPABILITY_DEFINITION`：18 个 runtime-global 与 tool-input 描述符、8 个 option 形状、2 个动态引用（model-routes / agent-types，活值绝不内嵌进静态数据）；只依赖 `capabilities.js` 与 `contract.js` 的类型，方向单向 |
| `contract.ts` | 348 | 契约机制：类型、`defineWorkflowCapabilityContract`（deepFreeze + 身份/引用冲突校验）、`assembleRuntimeBindings`/`projectStaticReferenceFacts`/`diagnoseAlignment`/`rpcDispatchNames`；导出已安装的 `WORKFLOW_CAPABILITY_CONTRACT` |
| `reference.ts` | 187 | 参考文档生成：`capabilities.md`（紧凑索引）、`capability-details.md`（详尽事实）、`README.md` 内嵌能力表；`writeWorkflowCapabilityPublications` 重写、`checkWorkflowCapabilityPublications` 漂移检查（CI/测试用） |

无目录级 `index.ts`：外部直达具体文件。

## 静态事实 → 运行时绑定 → 诊断

```text
definition.ts（纯数据字面量）
  │  defineWorkflowCapabilityContract：deepFreeze → validateDefinition
  │  （重复 id/global/implementation、悬空 optionShape/dynamicReference 即抛
  │    WorkflowCapabilityContractError，带 INVALID_CAPABILITY_DEFINITION 诊断）
  ▼
WORKFLOW_CAPABILITY_CONTRACT（模块加载时安装，唯一实例）
  ├─ assembleRuntimeBindings(impls)      run.ts 启动时调用：声明的实现缺失即抛；
  │                                      未声明的实现降级为 WARNING 诊断
  ├─ rpcDispatchNames                    transport === RPC 的入口名派生宿主 RPC
  │                                      白名单——声明与派发不可能漂移；新加入口
  │                                      默认 LOCAL（失败方向是拒绝而非放行）
  ├─ diagnoseAlignment({observedProjectGlobals})
  │                                      script-worker 回报 vm context 实测注入面，
  │                                      声明↔实测分叉（DECLARED_GLOBAL_UNOBSERVED /
  │                                      OBSERVED_GLOBAL_UNDECLARED）运行期即显形
  └─ projectStaticReferenceFacts()       reference.ts 投影出文档事实，活目录
                                         （model-routes/agent-types）只留 owner/
                                         itemShape/connection，不抄活值
```

## 对外接口与依赖

- `src/index.ts` 导出：`defineWorkflowCapabilityContract`、`WORKFLOW_CAPABILITY_CONTRACT`、`WORKFLOW_CAPABILITY_DEFINITION`、`WorkflowCapabilityContractError`、六个分类学 enum，及 `CapabilityDescriptor`/`CapabilityDiagnostic`/`WorkflowRuntimeImplementations` 等类型。
- `reference.ts` 的生成/校验函数**不在** `src/index.ts`：唯一消费者是 `scripts/generate-workflow-capabilities.ts`（重新生成或校验发布面）。
- 运行时消费者：`../run.ts`（绑定组装校验 + RPC 白名单 + 对齐诊断）；测试 `tests/workflow-capability-contract.test.ts` 锁死 RPC 名单与诊断行为。
- → 仅 `../../infra/runtime/errors.js`（错误类型）与 `package.json`（版本戳）；不依赖 workflow 其余文件，是被依赖的叶子。
