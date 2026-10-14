/**
 * 能力发现文档的分类学。
 *
 * 注意：这些是 TS `enum`，Node 默认 strip-only 无法直接加载
 * （需 --experimental-transform-types）。
 */
/** 按运行时与文档角色对工作流能力进行分类。 */
export enum CapabilityClassification {
  RUNTIME_GLOBAL = "runtime-global",
  WORKFLOW_TOOL_INPUT = "workflow-tool-input",
  SCRIPT_CONTRACT = "script-contract",
  COMPATIBILITY_BEHAVIOR = "compatibility-behavior",
  INTERNAL_SUBSTRATE = "internal-substrate",
  DYNAMIC_REFERENCE = "dynamic-reference",
}

/** 声明工作流作者应否使用某项能力。 */
export enum CapabilitySupport {
  SUPPORTED = "supported",
  COMPATIBILITY = "compatibility",
  INTERNAL = "internal",
}

/** 标识能力发现对应的、模型可见的表面。 */
export enum DiscoveryPlacement {
  COMPACT_GUIDANCE = "compact-guidance",
  WORKFLOW_AUTHORING_SKILL = "workflow-authoring-skill",
  NONE = "none",
}

/** 命名拥有某项能力行为的子系统。 */
export enum CapabilityOrigin {
  PROJECT = "project",
  TOOL_ADAPTER = "tool-adapter",
  VM_REALM = "vm-realm",
  LIVE_CONFIGURATION = "live-configuration",
}

/**
 * 运行时全局的投递方式——决定宿主是否可以代它执行实现。
 *
 * - `RPC`：worker 内的桩只是转发器，真正实现在宿主侧，结果经消息通道
 *   回传（agent/phase/checkpoint/... 等需要宿主能力的入口）。
 * - `LOCAL`：worker 自行构建，宿主永不代为执行——一类是接收脚本内函数的
 *   组合子（parallel/pipeline/retry/gate/loopUntilDry，函数无法跨线程传递），
 *   另一类是数据型全局（args/cwd/process/budget）。
 *
 * 宿主据此推导自己的 RPC 派发表，而不是另抄一份名单：新加入口默认`LOCAL`
 * （失败方向是拒绝，不是静默放行）。
 */
export enum RuntimeTransport {
  RPC = "rpc",
  LOCAL = "local",
}

/** 能力对齐诊断的严重级别。 */
export enum DiagnosticSeverity {
  ERROR = "error",
  WARNING = "warning",
  INFORMATION = "information",
}
