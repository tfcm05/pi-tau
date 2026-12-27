/**
 * 能力发现文档的分类学。
 *
 * 六个都是 **const 对象 + 字面量联合类型**，不是 TS `enum`：
 * - enum 需要 `--experimental-transform-types` 才能被 Node 直接加载（strip-only 不行），
 *   而本仓测试正是直接跑 `.ts`；用它会让整个契约模块无法加载。
 * - enum 在类型位置与值位置语义不同（`X.A` 是值、`X` 是类型），switch/穷尽检查上
 *   更容易写出"看起来对"的代码。
 * const 对象在值位置与类型位置都能用，且 `as const` 保留字面量类型用于穷尽检查。
 */

/** 按运行时与文档角色对工作流能力进行分类。 */
export const CapabilityClassification = {
  RUNTIME_GLOBAL: "runtime-global",
  WORKFLOW_TOOL_INPUT: "workflow-tool-input",
  SCRIPT_CONTRACT: "script-contract",
  COMPATIBILITY_BEHAVIOR: "compatibility-behavior",
  INTERNAL_SUBSTRATE: "internal-substrate",
  DYNAMIC_REFERENCE: "dynamic-reference",
} as const;
export type CapabilityClassification =
  (typeof CapabilityClassification)[keyof typeof CapabilityClassification];

/** 声明工作流作者应否使用某项能力。 */
export const CapabilitySupport = {
  SUPPORTED: "supported",
  COMPATIBILITY: "compatibility",
  INTERNAL: "internal",
} as const;
export type CapabilitySupport = (typeof CapabilitySupport)[keyof typeof CapabilitySupport];

/** 标识能力发现对应的、模型可见的表面。 */
export const DiscoveryPlacement = {
  COMPACT_GUIDANCE: "compact-guidance",
  WORKFLOW_AUTHORING_SKILL: "workflow-authoring-skill",
  NONE: "none",
} as const;
export type DiscoveryPlacement = (typeof DiscoveryPlacement)[keyof typeof DiscoveryPlacement];

/** 命名拥有某项能力行为的子系统。 */
export const CapabilityOrigin = {
  PROJECT: "project",
  TOOL_ADAPTER: "tool-adapter",
  VM_REALM: "vm-realm",
  LIVE_CONFIGURATION: "live-configuration",
} as const;
export type CapabilityOrigin = (typeof CapabilityOrigin)[keyof typeof CapabilityOrigin];

/**
 * 运行时全局的投递方式——决定宿主是否可以代它执行实现。
 *
 * - `RPC`：worker 内的桩只是转发器，真正实现在宿主侧，结果经消息通道
 *   回传（agent/phase/... 等需要宿主能力的入口）。
 * - `LOCAL`：worker 自行构建，宿主永不代为执行——一类是接收脚本内函数的
 *   组合子（parallel/pipeline/retry/gate/loopUntilDry），函数无法跨线程传递），
 *   另一类是数据型全局（args/cwd/process/budget）。
 *
 * 宿主据此推导自己的 RPC 派发表，而不是另抄一份名单：新增入口默认为 `LOCAL`
 * （失败方向是拒绝，不是静默放行）。
 */
export const RuntimeTransport = {
  RPC: "rpc",
  LOCAL: "local",
} as const;
export type RuntimeTransport = (typeof RuntimeTransport)[keyof typeof RuntimeTransport];

/** 计入 Worker 并发与宿主阶段结算的 RPC；phase 和 log 不启动工作。 */
export const WORK_RPCS: ReadonlySet<string> = new Set(["agent", "workflow", "verify", "judgePanel", "completenessCheck"]);

/** 能力对齐诊断的严重级别。 */
export const DiagnosticSeverity = {
  ERROR: "error",
  WARNING: "warning",
  INFORMATION: "information",
} as const;
export type DiagnosticSeverity = (typeof DiagnosticSeverity)[keyof typeof DiagnosticSeverity];
