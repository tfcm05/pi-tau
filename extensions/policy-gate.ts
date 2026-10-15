/**
 * 子代理 Policy Gate 薄加载器（经 subagentExtensionPaths 注入）。
 * 与 extensions/workflow.ts 同构：宿主 SDK + 编译图。
 */
const extension = await import("../dist/policy-gate.js");
export default extension.default;
