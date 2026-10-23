/**
 * 规划模式注册：会话生命周期、命令、tool hook、批准后的分发触发。
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { isBashLikeTool, isSafeCommand } from "../policy/bash.js";
import { isPlanningArtefactPath, isWriteTool } from "../policy/write.js";
import { planningPrompt, planRefinePrompt } from "../parse/prompts.js";
import { needsClarification } from "../artefact/complexity.js";
import {
  flatPathRejectReason,
  formatApproveSummary,
  formatTodosStatusLine,
  loadPlanArtefact,
  listPlanArtefactsDetailed,
  parsePlanRefId,
} from "../artefact/index.js";
import {
  clearGates,
  confirmEnableAutoCascade,
  confirmEnableCascade,
  confirmEnableDispatchPerm,
  loadTodos,
  loadTodosWithMeta,
  setCascade,
  setDispatchPerm,
  setGates,
  YOLO_HEADLESS_FLAG,
} from "../todos/index.js";
import {
  PLAN_SESSION_ENTRY,
  clearPermissionOnResume,
  restorePlanSessionFromBranch,
  toPlanSessionSnapshot,
  unconsumedWorkflowResult,
  type PlanSessionState,
} from "./persist.js";
import { shapePlanContext } from "./context.js";
import { startPlanDispatch } from "./dispatch.js";
import { runExplicitApproveFlow, runPlanTurn } from "./turn.js";
import {
  PLAN_COMMAND_ARGUMENT_HINT,
  planSlashListDescription,
  formatPlanHelp,
  formatPlanUsageLine,
  getPlanArgumentCompletions,
  parsePlanSlashArgs,
} from "./slash.js";

export interface PlanModeOptions {
  getManager: () => WorkflowManager;
  getCwd: () => string;
  /** saved 工作流存储，用于解析规划者选定的脚本名。 */
  getStorage: () => WorkflowStorage | undefined;
}

// 计划会话：编写 与 批准分发 分阶段。/plan <任务> 进入，子命令见 slash.ts；
// 每次 Tasks/revise sync 后有 UI 再弹批准框（主路径；批准 / 开启级联·分发权限 / 修改；关掉框不分发）。
// /plan approve 为无 UI / 规划模式外入口。 [PLAN COMPLETE]=结束规划阶段；[WORKFLOW COMPLETE]=整段收工（均须无待批 Tasks）。
// 状态经 plan-session custom entry 持久化，session_start 时恢复。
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
    // COMPLETE / WORKFLOW COMPLETE / /plan exit：关两闸（≠ 清 HEADLESS）。
    if (session?.planId) clearGates(getCwd(), session.planId);
    session = null;
    persistSession();
    ctx.ui.setStatus("plan-mode", undefined);
    ctx.ui.setStatus("plan-perm", undefined);
    ctx.ui.notify(notify, "info");
    // 不持久化 plan-mode-end；context idle：L1 剥卡 + L2 stub 规划正文 + 当次 OFF。
  }

  function enterPlan(task: string, initial?: Partial<Omit<PlanSession, "task">>): void {
    const clarifyFirst = needsClarification(task);
    session = {
      task,
      cascade: false, // 产品面已删；忽略 initial.cascade，勿升级为任一门闸（级联/分发权限）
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
        ? "已放开规划限制（仅规划主会话）：shell 与写入不再拦截。不影响子代理 TaskPolicy。resume/reload 后自动恢复限制。查看：/plan status。"
        : "已恢复规划限制：shell 只读白名单 + 写入仅规划产物。查看：/plan status。",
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
        `已恢复规划模式：${taskLabel}。/plan unlock 不会跨会话保持——限制已重新开启，需要时再 /plan unlock on。`,
        "warning",
      );
    } else {
      ctx.ui.notify(`已恢复规划模式：${taskLabel}`, "info");
    }
    await reattachActiveRun(ctx, entries);
  }


  function printPlan(text: string): void {
    pi.sendMessage({ customType: "plan", content: text, display: true });
  }

  function formatSessionStatus(s: PlanSession): string {
    const task = s.task.length > 72 ? s.task.slice(0, 72) + "…" : s.task;
    const plan =
      s.planId && s.planRev != null
        ? `${s.planId}@${s.planRev}${s.planPath ? ` · ${s.planPath}` : ""}${s.savedName ? ` → saved ${s.savedName}` : ""}`
        : "（尚未绑定 — 先写出 Tasks 或 .pi/plans/<id>/plan.md）";
    const perm = s.allowPermission
      ? "已放开（仅规划主会话；不影响子代理 TaskPolicy；/plan unlock off 可关）"
      : "限制中（shell 只读 · 写入仅规划产物；/plan unlock on 仅放开规划主会话）";
    const run = s.activeRunId ? s.activeRunId : "无";
    const fail = s.lastFailedRunId ? s.lastFailedRunId : "无";
    let cascadeLine = "级联：关";
    let dispatchLine = "分发权限：—";
    if (s.planId) {
      try {
        const meta = loadTodosWithMeta(getCwd(), s.planId);
        const on = meta.state.cascade === true;
        cascadeLine = on ? "级联：开" : "级联：关";
        dispatchLine = on
          ? meta.state.dispatchPerm === true
            ? "分发权限：开"
            : "分发权限：关"
          : "分发权限：—";
      } catch {
        cascadeLine = "级联：（待办不可用）";
        dispatchLine = "分发权限：（待办不可用）";
      }
    }
    return [
      "规划会话",
      `  任务：${task}`,
      `  产物：${plan}`,
      `  澄清：${s.clarified ? "是" : "否（复杂任务请先 ASK/CHOOSE）"}`,
      `  权限：${perm}`,
      `  轮次：${s.round}`,
      `  ${cascadeLine}`,
      `  ${dispatchLine}`,
      `  进行中：${run}`,
      `  可重跑：${fail}`,
      "",
      formatPlanUsageLine(),
    ].join("\n");
  }

  function formatPlanList(cwd: string): string {
    const { plans: listed, flatWarning } = listPlanArtefactsDetailed(cwd);
    if (!listed.length) {
      const empty = "还没有 .pi/plans 产物（仅认 <id>/plan.md）。\n\n" + formatPlanUsageLine();
      return flatWarning ? flatWarning + "\n\n" + empty : empty;
    }
    const lines = listed.map((p) => {
      const task = p.task.length > 40 ? p.task.slice(0, 40) + "…" : p.task;
      return `· ${p.planId}@${p.rev}  ${p.path}  ${task}`;
    });
    const head = flatWarning ? [flatWarning, "", "计划产物："] : ["计划产物："];
    return [...head, ...lines, "", formatPlanUsageLine()].join("\n");
  }

  async function approveFromSlash(ctx: ExtensionCommandContext, refArg?: string): Promise<void> {
    const cwd = getCwd();

    // MF4：模式外强制显式 id@rev；不进规划、不 persist。
    if (!session) {
      const parsed = refArg ? parsePlanRefId(refArg) : undefined;
      if (!parsed) {
        ctx.ui.notify(
          "当前不在规划模式。批准须带显式引用：/plan approve <id@rev>。",
          "warning",
        );
        return;
      }
      const doc = loadPlanArtefact(cwd, parsed.planId);
      if (!doc) {
        ctx.ui.notify(`找不到计划 ${parsed.planId}`, "warning");
        return;
      }
      if (doc.rev !== parsed.rev) {
        ctx.ui.notify(
          `磁盘上是 ${doc.planId}@${doc.rev}，不是你指定的 @${parsed.rev}。请按当前 rev 再批。`,
          "warning",
        );
        return;
      }
      const ephemeral: PlanSession = {
        task: doc.task || doc.planId,
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: doc.planId,
        planPath: doc.path,
        planRev: doc.rev,
      };
      await startPlanDispatch(
        {
          getManager,
          getCwd,
          getStorage: options.getStorage,
          persistSession: () => {
            /* 模式外瞬时会话：不落 plan-session */
          },
        },
        ctx,
        ephemeral,
        doc,
        { issuer: "user-approve" },
      );
      return;
    }

    // 模式内：可无 ref（用绑定）或显式 id@rev。
    let doc = undefined as ReturnType<typeof loadPlanArtefact>;
    if (refArg) {
      const parsed = parsePlanRefId(refArg);
      if (parsed) {
        doc = loadPlanArtefact(cwd, parsed.planId);
        if (doc && doc.rev !== parsed.rev) {
          ctx.ui.notify(
            `磁盘上是 ${doc.planId}@${doc.rev}，不是你指定的 @${parsed.rev}。改文件后请再批准当前 rev，或 /plan show ${doc.planId}。`,
            "warning",
          );
          return;
        }
      } else {
        doc = loadPlanArtefact(cwd, refArg);
      }
    } else {
      const flatReason = flatPathRejectReason(session.planPath);
      if (flatReason) {
        ctx.ui.notify(`批准失败（旧平铺路径）：${flatReason}`, "error");
        return;
      }
      const id = session.planId;
      if (!id) {
        ctx.ui.notify("还没有绑定产物。先让模型写出 Tasks，或 /plan list 后 /plan approve <id@rev>。", "warning");
        return;
      }
      doc = loadPlanArtefact(cwd, id);
    }
    if (!doc) {
      ctx.ui.notify(refArg ? `找不到计划 ${refArg}` : "找不到当前绑定的计划文件。", "warning");
      return;
    }

    if (session.activeRunId) {
      const manager = getManager();
      const runId = session.activeRunId;
      const status =
        manager.getRun(runId)?.status ??
        manager.listRuns().find((run) => run.runId === runId)?.status;
      if (status === "running" || status === "pending" || status === "paused") {
        ctx.ui.notify(`上一轮分发仍在进行（${runId}），结果回传前请勿再次批准。`, "warning");
        return;
      }
    }

    await runExplicitApproveFlow(ctx, session, doc, {
      pi,
      getManager,
      getCwd,
      getStorage: options.getStorage,
      persistSession,
    });
  }

  // argumentHint：pi-tui SlashCommand / 内置命令官方字段；扩展 RegisteredCommand 类型未声明，
  // loader 仍会 ...options 存下。interactive-mode 转补全时暂不拷贝，故 description 已含提示。
  // argumentHint：pi-tui SlashCommand / 内置命令官方字段；扩展 RegisteredCommand 类型未声明，
  // loader 仍会 ...options 存下。interactive-mode 转补全时暂不拷贝，故 description 已含提示。
  pi.registerCommand(
    "plan",
    {
      description: planSlashListDescription(),
      argumentHint: PLAN_COMMAND_ARGUMENT_HINT,
      getArgumentCompletions: getPlanArgumentCompletions,
      async handler(args: string, ctx: ExtensionCommandContext) {
        const intent = parsePlanSlashArgs(args);

        switch (intent.kind) {
          case "help":
            await printPlan(formatPlanHelp());
            return;
          case "exit":
            if (!session) return ctx.ui.notify("当前不在规划模式。", "info");
            exitPlan(ctx, "已退出规划模式。");
            return;
          case "unlock": {
            if (!session) return ctx.ui.notify("当前不在规划模式。", "warning");
            const next =
              intent.mode === "on" ? true : intent.mode === "off" ? false : !session.allowPermission;
            setPermission(ctx, next);
            return;
          }
          case "status":
            if (!session) {
              await printPlan("当前不在规划模式。\n\n" + formatPlanUsageLine());
              return;
            }
            await printPlan(formatSessionStatus(session));
            return;
          case "list":
            await printPlan(formatPlanList(getCwd()));
            return;
          case "show": {
            const id = intent.id || session?.planId;
            if (!id) {
              await printPlan(formatPlanList(getCwd()));
              return;
            }
            const doc = loadPlanArtefact(getCwd(), id);
            if (!doc) return ctx.ui.notify(`找不到计划 ${id}`, "warning");
            await printPlan(`${formatApproveSummary(doc)}\n${formatTodosStatusLine(doc, getCwd())}\n\n${formatPlanUsageLine()}`);
            return;
          }
          case "cascade": {
            if (intent.mode === "invalid") {
              ctx.ui.notify("用法：/plan cascade on|off。开启须确认（不含跳过批准框）。", "warning");
              return;
            }
            const id = session?.planId;
            if (!id) {
              ctx.ui.notify("当前无绑定产物，无法切换级联。", "warning");
              return;
            }
            if (intent.mode === "off") {
              setCascade(getCwd(), id, false);
              ctx.ui.notify("已关级联（分发权限一并关闭）。", "info");
              return;
            }
            const uiPresent =
              typeof (ctx as { hasUI?: boolean }).hasUI === "boolean"
                ? (ctx as { hasUI?: boolean }).hasUI === true
                : typeof ctx.ui?.confirm === "function" || typeof ctx.ui?.select === "function";
            if (uiPresent) {
              const ok = await confirmEnableCascade(ctx.ui);
              if (!ok) {
                ctx.ui.notify("已取消，级联仍关。", "info");
                return;
              }
            }
            // 级联弱确认；无 UI 也可直接开（不含自动批）
            setCascade(getCwd(), id, true);
            ctx.ui.notify("已开级联：回传后继续规划，每轮仍确认分发。", "info");
            return;
          }
          case "dispatch-perm": {
            if (intent.mode === "invalid") {
              ctx.ui.notify(
                `用法：/plan dispatch-perm on|off [${YOLO_HEADLESS_FLAG}]（别名 dispatch）。开启须级联已开，且确认或带旗。`,
                "warning",
              );
              return;
            }
            const id = session?.planId;
            if (!id) {
              ctx.ui.notify("当前无绑定产物，无法切换分发权限。", "warning");
              return;
            }
            if (intent.mode === "off") {
              setDispatchPerm(getCwd(), id, false);
              ctx.ui.notify("已关分发权限。", "info");
              return;
            }
            let cascadeOn = false;
            try {
              cascadeOn = loadTodos(getCwd(), id).cascade === true;
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              ctx.ui.notify(`待办拒载：${msg}`, "error");
              return;
            }
            if (!cascadeOn) {
              ctx.ui.notify("须先 /plan cascade on，才能开启分发权限。", "warning");
              return;
            }
            const uiPresent =
              typeof (ctx as { hasUI?: boolean }).hasUI === "boolean"
                ? (ctx as { hasUI?: boolean }).hasUI === true
                : typeof ctx.ui?.confirm === "function" || typeof ctx.ui?.select === "function";
            if (!uiPresent) {
              if (!intent.understandAutoDispatch) {
                ctx.ui.notify(
                  `无 UI 开启分发权限须带 ${YOLO_HEADLESS_FLAG}（将跳过批准框并自动 materialize/start）。`,
                  "warning",
                );
                return;
              }
              setDispatchPerm(getCwd(), id, true);
              ctx.ui.notify("已开分发权限（无头确认旗）。有新 Tasks 且设 HEADLESS env 才会自动批。", "warning");
              return;
            }
            const ok = await confirmEnableDispatchPerm(ctx.ui);
            if (!ok) {
              ctx.ui.notify("已取消，分发权限仍关。", "info");
              return;
            }
            setDispatchPerm(getCwd(), id, true);
            ctx.ui.notify(
              "已开分发权限：有新 Tasks 将跳过批准框自动 materialize/start（仍 ≠ 无头 env）。",
              "warning",
            );
            return;
          }
          case "auto-cascade": {
            if (intent.mode === "invalid") {
              ctx.ui.notify(
                `用法：/plan auto-cascade on|off [${YOLO_HEADLESS_FLAG}]（别名 cascade-auto / yolo）。联开两闸须确认或带旗。`,
                "warning",
              );
              return;
            }
            const id = session?.planId;
            if (!id) {
              ctx.ui.notify("当前无绑定产物，无法切换级联/分发权限。", "warning");
              return;
            }
            if (intent.mode === "off") {
              setGates(getCwd(), id, { cascade: false, dispatchPerm: false });
              ctx.ui.notify("已关级联与分发权限。", "info");
              return;
            }
            const uiPresent =
              typeof (ctx as { hasUI?: boolean }).hasUI === "boolean"
                ? (ctx as { hasUI?: boolean }).hasUI === true
                : typeof ctx.ui?.confirm === "function" || typeof ctx.ui?.select === "function";
            if (!uiPresent) {
              if (!intent.understandAutoDispatch) {
                ctx.ui.notify(
                  `无 UI 联开两闸须带 ${YOLO_HEADLESS_FLAG}（将跳过批准框并自动 materialize/start）。`,
                  "warning",
                );
                return;
              }
              setGates(getCwd(), id, { cascade: true, dispatchPerm: true });
              ctx.ui.notify("已开级联并允许自动分发（无头确认旗）。有新 Tasks 且设 HEADLESS env 才会自动批。", "warning");
              return;
            }
            const ok = await confirmEnableAutoCascade(ctx.ui);
            if (!ok) {
              ctx.ui.notify("已取消，两闸仍关。", "info");
              return;
            }
            setGates(getCwd(), id, { cascade: true, dispatchPerm: true });
            ctx.ui.notify(
              "已开级联并允许自动分发：回传后推进；有新 Tasks 将自动批准分发（仍 ≠ 无头 env）。",
              "warning",
            );
            return;
          }
          case "approve":
            await approveFromSlash(ctx, intent.ref);
            return;
          case "start":
            enterPlan(intent.task);
            applyPlanUi(ctx);
            pi.sendMessage(
              {
                customType: "plan-mode-start",
                content: planningPrompt(intent.task, { clarifyFirst: needsClarification(intent.task) }),
                display: false,
              },
              { triggerTurn: true },
            );
            return;
        }
      },
    } as Parameters<ExtensionAPI["registerCommand"]>[1] & { argumentHint?: string },
  );

  // 会话切换/恢复时从 custom entry（或旧 transcript）重建规划模式，避免内存态丢失。
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    void restoreFromSession(ctx);
  });

  // 状态卡只存在于当次请求。before_agent_start 的 message 会落成 custom_message，中断后仍留在会话里。
  pi.on("context", (event) => ({
    messages: shapePlanContext(event.messages, session) as typeof event.messages,
  }));

  // 将写入限制为规划产物，将 shell 限制为只读命令（/plan unlock 时两者都跳过）。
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
          reason: `Plan mode: shell read-only — blocked. See /plan help.\nCommand: ${command}`,
        };
      }
      return;
    }
    if (isWriteTool(tool)) {
      const path = typeof input.path === "string" ? input.path : "";
      if (!isPlanningArtefactPath(path, getCwd())) {
        return {
          block: true,
          reason: `Plan mode: writes limited to planning artefacts — blocked. See /plan help.\nPath: ${path}`,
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
