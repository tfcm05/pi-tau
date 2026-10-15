/**
 * TODO(P1.5): 路径 B — `customTools` 双轨旁路。
 *
 * P1 主闸仍是路径 A（subagentExtensionPaths + policy-gate on tool_call）。
 * 路径 B 若半吊子接入会与 fail-closed 启动断言打架，故本里程碑刻意不做。
 * 落地前必须：与 prepareAgentPolicyGate 同断言、不得降级粗名单、Eval E2 覆盖。
 */
export const PATH_B_CUSTOM_TOOLS_TODO = "P1.5" as const;
