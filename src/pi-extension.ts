/**
 * 顶层入口：把各模块接起来，没有自己的功能。
 *
 * - `ask` / `permission` / `goal` / `worktree` 各自注册自己的工具、命令与会话钩子；
 * - `workflow` 的 manager、工具与斜杠、结果投递、reload/handoff 与 `workflow_control`
 *   的暴露都在 `workflow/commands/extension.ts`，这里只转发薄壳需要的冷启动钩子；
 * - 共享的只有斜杠旁路输出渲染器与斜杠回显跟踪（冷启动转发用）。
 */

import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { trackSlashHandler, forwardSlashHandler } from "./hydrate-forward.js";
import { sessionFileCwd } from "./session-file-cwd.js";
import { registerSlashOutputRenderers } from "./slash-output.js";
import { registerGoal } from "./goal/index.js";
import { registerAskTool } from "./ask/index.js";
import {
  registerPermissionCommand,
  registerRuleGate,
  SessionPermissionApprovals,
} from "./permission/index.js";
import {
  createSandboxPolicyStore,
  registerMainSessionSandbox,
  registerSandboxCommand,
} from "./sandbox/index.js";
import { registerWorktree } from "./worktree/index.js";
import {
  bindWorkflowExtension,
  type BoundWorkflowExtension,
  type WorkflowShutdownEvent,
} from "./workflow/commands/extension.js";

export { installHostCreateAgentSession } from "./workflow/agents/agent/host-sdk.js";
export { installHostSessionCapture } from "./workflow/ui/delivery/host-session-capture.js";

export { sessionFileCwd };
export { forwardSlashHandler };

let activeWorkflow: BoundWorkflowExtension | undefined;
let activeSessionStart: ((event: unknown, ctx: ExtensionContext) => void) | undefined;

/** 薄壳桩在 hydrate 后转发到真工具。 */
export function getBoundWorkflowTools(): BoundWorkflowExtension["tools"] | undefined {
  return activeWorkflow?.tools;
}

/** 薄壳在 hydrate 后手动重放首帧 session_start（该事件在 bind 前已结束）。 */
export function applySessionStart(event: unknown, ctx: ExtensionContext): void {
  if (!activeSessionStart) {
    throw new Error("applySessionStart: extension not bound yet");
  }
  activeSessionStart(event, ctx);
}

/**
 * 薄壳在「shutdown 与 hydrate 竞速」时手动清理：emit 会 slice 快照 handlers，
 * bind 中途注册的 session_shutdown 进不了当次快照。
 */
export function applySessionShutdown(event?: WorkflowShutdownEvent): void {
  activeWorkflow?.applySessionShutdown(event);
}

/**
 * 重图绑定：注册各模块，挂会话生命周期。
 * 由薄壳 hydrate 调用；也可直接作为扩展工厂（测/旧入口）。
 */
export function bindExtension(pi: ExtensionAPI) {
  const registerCommand = pi.registerCommand.bind(pi);
  (pi as ExtensionAPI).registerCommand = ((name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
    if (options && typeof options.handler === "function") {
      trackSlashHandler(name, options.handler);
    }
    return registerCommand(name, options);
  }) as ExtensionAPI["registerCommand"];

  // 当前宿主会话项目根：各模块和 workflow 的 session_start 对账都读写这一份。
  let cwd = resolve(process.cwd());
  const getCwd = () => cwd;
  // 沙箱策略只在当前会话内存里，随会话开始/结束恢复紧默认；不落盘。
  const sandboxPolicy = createSandboxPolicyStore();
  const getSandboxPolicy = () => sandboxPolicy.get();

  registerAskTool(pi);
  // 规则钩子：模型每次调工具前问一次规则库（allow 直接跑 / deny 拦下 / ask 问用户）。
  // 会话级临时全开（ask 弹窗的“本次”与 /permission 命令）共用同一份内存状态。
  const permissionApprovals = new SessionPermissionApprovals();
  registerRuleGate(pi, { getCwd, approvals: permissionApprovals });
  registerPermissionCommand(pi, { approvals: permissionApprovals });
  // 主会话由当前会话沙箱策略决定，/sandbox 切换；子代理是否采用由 workflow 脚本决定。
  registerMainSessionSandbox(pi, { getCwd, getSandboxPolicy });
  registerSandboxCommand(pi, { policy: sandboxPolicy });
  const restoreGoal = registerGoal(pi, { getCwd });
  registerWorktree(pi, { getCwd });
  // 斜杠命令回显走会话条目：可见，但不是用户消息、不进模型上下文。
  registerSlashOutputRenderers(pi);

  // workflow 自己装配 manager/工具/命令/投递与会话生命周期。
  const workflow = bindWorkflowExtension(pi, {
    getCwd,
    setCwd: (next) => {
      cwd = resolve(next);
    },
    getSandboxPolicy,
  });
  activeWorkflow = workflow;

  // 顶层先更新共享 cwd、重置会话临时策略并恢复独立 Goal，再把会话开始交给 workflow；
  // 这样即使 workflow 后续步骤失败，permission/worktree/goal 读到的仍是本会话 cwd 与状态。
  const startSession = (event: unknown, ctx: ExtensionContext) => {
    cwd = resolve(ctx.cwd || process.cwd());
    sandboxPolicy.reset();
    restoreGoal(ctx);
    workflow.applySessionStart(event, ctx);
  };
  activeSessionStart = startSession;
  pi.on("session_start", startSession);
  pi.on("session_shutdown", (event) => {
    sandboxPolicy.reset();
    workflow.applySessionShutdown(event);
  });

  // 冷启动竞速：before_agent_start 在 bind 前已发出，薄壳补调 restoreGoal 恢复本分支 Goal 状态。
  return restoreGoal;
}

/** 直接加载重图时的工厂（测试 / 非薄壳入口）。 */
export default function extension(pi: ExtensionAPI): void {
  bindExtension(pi);
}
