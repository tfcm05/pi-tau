/**
 * 规划模式注册：会话生命周期、命令、tool hook、分发触发。
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { isBashLikeTool, isSafeCommand } from "../policy/bash.js";
import { isPlanningArtefactPath, isWriteTool } from "../policy/write.js";
import { planningPrompt, planRefinePrompt } from "../parse/prompts.js";
import { needsClarification } from "../artefact/complexity.js";
import { formatApproveSummary, loadPlanArtefact, listPlanArtefacts } from "../artefact/index.js";
import {
  PLAN_SESSION_ENTRY,
  clearPermissionOnResume,
  restorePlanSessionFromBranch,
  toPlanSessionSnapshot,
  unconsumedWorkflowResult,
  type PlanSessionState,
} from "./persist.js";
import { shapePlanContext } from "./context.js";
import { runPlanTurn } from "./turn.js";

export interface PlanModeOptions {
  getManager: () => WorkflowManager;
  getCwd: () => string;
  /** saved 工作流存储，用于解析规划者选定的脚本名。 */
  getStorage: () => WorkflowStorage | undefined;
}

// 计划会话是持续的规划-分发循环：只由 /plan <任务> 进入，
// 逐轮分发工作流并根据回传结果继续规划，直至模型输出 [PLAN COMPLETE]
// 或 /plan off 退出。状态经 plan-session custom entry 持久化，session_start 时恢复。
type PlanSession = PlanSessionState;

export function registerPlanMode(pi: ExtensionAPI, options: PlanModeOptions): void {
  const { getManager, getCwd } = options;
  let session: PlanSession | null = null;

  type UiStatusCtx = {
    ui: {
      setStatus(key: string, value: unknown): void;
      notify(message: string, type?: "info" | "warning" | "error"): void;
      theme: { fg(color: string, text: string): unknown };
    };
  };

  function persistSession(): void {
    pi.appendEntry(PLAN_SESSION_ENTRY, toPlanSessionSnapshot(session));
  }

  function applyPlanUi(ctx: UiStatusCtx): void {
    if (!session) {
      ctx.ui.setStatus("plan-mode", undefined);
      ctx.ui.setStatus("plan-perm", undefined);
      return;
    }
    ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
    ctx.ui.setStatus(
      "plan-perm",
      session.allowPermission ? ctx.ui.theme.fg("warning", "plan 全开") : undefined,
    );
  }

  function exitPlan(
    ctx: { ui: { setStatus(key: string, value: unknown): void; notify(message: string, type?: "info" | "warning" | "error"): void } },
    notify: string,
  ): void {
    session = null;
    persistSession();
    ctx.ui.setStatus("plan-mode", undefined);
    ctx.ui.setStatus("plan-perm", undefined);
    ctx.ui.notify(notify, "info");
    // 不写 plan-mode-end。下一次 context 因 session 为空会拿掉旧的规划卡。
  }

  function enterPlan(task: string, initial?: Partial<Omit<PlanSession, "task">>): void {
    const clarifyFirst = needsClarification(task);
    session = {
      task,
      cascade: initial?.cascade ?? false,
      round: initial?.round ?? 0,
      allowPermission: initial?.allowPermission ?? false,
      // 简单任务视为已澄清；复杂任务等 [PLAN ASK]/CHOOSE 回答后再 true
      clarified: initial?.clarified ?? !clarifyFirst,
      ...(initial?.planId ? { planId: initial.planId } : {}),
      ...(initial?.planPath ? { planPath: initial.planPath } : {}),
      ...(initial?.planRev != null ? { planRev: initial.planRev } : {}),
      ...(initial?.savedName ? { savedName: initial.savedName } : {}),
      ...(initial?.lastFailedRunId ? { lastFailedRunId: initial.lastFailedRunId } : {}),
    };
    persistSession();
  }

  function setPermission(ctx: ExtensionCommandContext, next: boolean): void {
    if (!session) return;
    session.allowPermission = next;
    persistSession();
    applyPlanUi(ctx);
    ctx.ui.notify(
      next
        ? "规划模式权限已放开（仅当前会话）：只读 shell 白名单与写入路径都不再拦截。resume/reload 后会自动恢复限制。"
        : "规划模式权限已恢复：shell 只读白名单 + 写入仅规划产物。",
      next ? "warning" : "info",
    );
  }

  async function reattachActiveRun(ctx: ExtensionContext, entries: unknown[]): Promise<void> {
    if (!session) return;
    const runId = session.activeRunId;
    if (runId) {
      const manager = getManager();
      const status = manager.getRun(runId)?.status ?? manager.listRuns().find((run) => run.runId === runId)?.status;
      if (!status) {
        session.activeRunId = undefined;
        persistSession();
        ctx.ui.notify(`分发 ${runId} 已不在记录中，不再等待它的结果。`, "warning");
      } else if (status === "paused") {
        try {
          const ok = await manager.resume(runId);
          ctx.ui.notify(
            ok ? `已接回暂停的分发 ${runId}。` : `暂停的分发 ${runId} 未能接回。`,
            ok ? "info" : "warning",
          );
        } catch (error) {
          ctx.ui.notify(
            `暂停的分发 ${runId} 未能接回：${error instanceof Error ? error.message : error}`,
            "warning",
          );
        }
        return;
      } else if (status === "running" || status === "pending") {
        ctx.ui.notify(`分发 ${runId} 仍在进行，结果回传前不会再次分发。`, "info");
        return;
      }
    }
    if (!session) return;
    if (unconsumedWorkflowResult(entries)) {
      if (session.activeRunId) {
        session.activeRunId = undefined;
        persistSession();
      }
      pi.sendMessage(
        { customType: "plan-mode-refine", content: planRefinePrompt(), display: false },
        { triggerTurn: true },
      );
      ctx.ui.notify("分发结果已在会话里，已继续规划。", "info");
      return;
    }
    const activeRunId = session.activeRunId;
    if (!activeRunId) return;
    const manager = getManager();
    const status =
      manager.getRun(activeRunId)?.status ??
      manager.listRuns().find((run) => run.runId === activeRunId)?.status;
    const resultDelivered = entries.some((entry) => {
      const item = entry as { type?: string; customType?: string };
      return item?.type === "custom_message" && item.customType === "workflow-result";
    });
    if (resultDelivered && (status === "completed" || status === "failed" || status === "aborted")) {
      session.activeRunId = undefined;
      persistSession();
    }
  }

  async function restoreFromSession(ctx: ExtensionContext): Promise<void> {
    session = null;
    applyPlanUi(ctx);
    let entries: unknown[] = [];
    try {
      entries = ctx.sessionManager.getBranch();
    } catch (error) {
      ctx.ui.notify(
        `无法读取会话分支，规划模式未恢复：${error instanceof Error ? error.message : error}`,
        "warning",
      );
      return;
    }
    const restored = restorePlanSessionFromBranch(entries);
    if (!restored) return;
    const { state, clearedPermission } = clearPermissionOnResume(restored);
    session = state;
    if (clearedPermission) persistSession();
    applyPlanUi(ctx);
    const taskLabel = state.task.length > 48 ? state.task.slice(0, 48) + "…" : state.task;
    if (clearedPermission) {
      ctx.ui.notify(
        `已恢复规划模式：${taskLabel}。/plan permission 不会跨会话保持——限制已重新开启，需要时再执行 /plan permission on。`,
        "warning",
      );
    } else {
      ctx.ui.notify(`已恢复规划模式：${taskLabel}`, "info");
    }
    await reattachActiveRun(ctx, entries);
  }


  pi.registerCommand("plan", {
    description: "规划分发：/plan <任务> 进入；/plan show [id] 查看产物；/plan off；/plan permission [on|off]（仅当前会话）",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const raw = args.trim();
      const [head, ...rest] = raw.split(/\s+/);
      const sub = (head ?? "").toLowerCase();
      if (sub === "off") {
        if (!session) return ctx.ui.notify("当前不在规划模式。", "info");
        exitPlan(ctx, "已退出规划模式。");
        return;
      }
      if (sub === "permission") {
        if (!session) return ctx.ui.notify("当前不在规划模式。", "warning");
        const arg = (rest[0] ?? "").toLowerCase();
        const next = arg === "on" ? true : arg === "off" ? false : !session.allowPermission;
        setPermission(ctx, next);
        return;
      }
      if (sub === "show") {
        const id = rest[0] || session?.planId;
        if (!id) {
          const listed = listPlanArtefacts(getCwd());
          if (!listed.length) return ctx.ui.notify("还没有 .pi/plans 产物。", "info");
          return ctx.ui.notify(
            listed.map((p) => `${p.planId}@${p.rev}  ${p.path}  ${p.task.slice(0, 40)}`).join("\n"),
            "info",
          );
        }
        const doc = loadPlanArtefact(getCwd(), id);
        if (!doc) return ctx.ui.notify(`找不到计划 ${id}`, "warning");
        return ctx.ui.notify(formatApproveSummary(doc), "info");
      }
      if (!raw) return ctx.ui.notify("用法：/plan <任务> · /plan show [id] · /plan off · /plan permission [on|off]", "warning");
      enterPlan(raw);
      ctx.ui.setStatus("plan-mode", ctx.ui.theme.fg("warning", "⏸ plan"));
      pi.sendMessage(
        { customType: "plan-mode-start", content: planningPrompt(raw, { clarifyFirst: needsClarification(raw) }), display: false },
        { triggerTurn: true },
      );
    },
  });

  // 会话切换/恢复时从 custom entry（或旧 transcript）重建规划模式，避免内存态丢失。
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    void restoreFromSession(ctx);
  });

  // 状态卡只存在于当次请求。before_agent_start 的 message 会落成 custom_message，中断后仍留在会话里。
  pi.on("context", (event) => ({
    messages: shapePlanContext(event.messages, session) as typeof event.messages,
  }));

  // 将写入限制为规划产物，将 shell 限制为只读命令（/plan permission 时两者都跳过）。
  // 这些钩子只约束规划主会话；分发出去的子代理不受 plan 策略约束（见 plan/README）。
  pi.on("tool_call", async (event) => {
    if (!session) return;
    if (session.allowPermission) return;
    const tool = event.toolName;
    // event.input 是各工具参数的联合类型，不能直接点 .command / .path
    const input = event.input as Record<string, unknown>;
    if (isBashLikeTool(tool)) {
      const command = typeof input.command === "string" ? input.command : "";
      if (!isSafeCommand(command)) {
        return {
          block: true,
          reason: `Plan mode: shell is restricted to read-only commands (this command was blocked). Output Tasks/Agents/Script for dispatch, or output [PLAN COMPLETE] to end planning.\nCommand: ${command}`,
        };
      }
      return;
    }
    if (isWriteTool(tool)) {
      const path = typeof input.path === "string" ? input.path : "";
      if (!isPlanningArtefactPath(path, getCwd())) {
        return {
          block: true,
          reason: `Plan mode: writes are limited to planning artefacts (.pi/agents/*.md, ~/.pi/agent/agents/*.md, saved scripts *.json, .pi/plans/*.md). Source-code changes are done by sub-agents at dispatch time.\nPath: ${path}`,
        };
      }
    }
  });

  // 每轮结束的判定与分发全部在回合引擎里；此处只把注册器的状态与宿主回调接进去。
  // 显式取值器而非转发 options 对象：新增依赖时编译器会在此报错，
  // 而不是在别处静默跳过（`options.getX?.()` 少一处 `?.` 就能编译通过）。
  pi.on("agent_end", (event, ctx) =>
    runPlanTurn(event, ctx, {
      pi,
      get session() {
        return session;
      },
      getManager,
      getCwd,
      getStorage: options.getStorage,
      exitPlan,
      persistSession,
    }),
  );
}
