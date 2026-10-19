/**
 * agent_end 回合引擎：完成 / 澄清 / 同步产物。
 * 每次 sync 出可批准产物后：默认有 UI 再弹批准选择框；自动级联分发开时自动再批（issuer yolo-auto）。
 * `/plan approve` 为无 UI / 规划模式外入口。自动级联分发 ≠ HEADLESS：无 UI 仍须 env。
 * [PLAN COMPLETE] = 结束规划阶段；[WORKFLOW COMPLETE] = 整段分发收工。
 *
 * plan 不另起运行时：批准只是把版本化产物交进管理器。
 */

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import {
  APPROVE_PREFIX,
  DISPATCH_RESUME_LAST,
  approveLabelFor,
  flatPathRejectReason,
  formatApproveSummary,
  loadPlanArtefact,
  matchesApprovedRef,
  needsClarification,
  syncArtefactFromDispatchPlan,
  type PlanArtefact,
} from "../artefact/index.js";
import {
  advanceCurrent,
  clearYolo,
  confirmEnableYolo,
  loadTodos,
  loadTodosWithMeta,
  setYolo,
  YOLO_LEGACY_CLEARED_NOTIFY,
} from "../todos/index.js";
import { bindArtefactToSession, startPlanDispatch } from "./dispatch.js";
import { type PlanInteraction, showPlanInteraction } from "../ui.js";
import {
  extractDispatchPlan,
  extractPlanInteraction,
  getTextContent,
  isAssistantMessage,
  type MinimalMessage,
  type TextBlock,
} from "../parse/parse.js";
import { planClarifyRequiredPrompt, planRefinePrompt } from "../parse/prompts.js";
import type { PlanSessionState } from "./persist.js";

export const DISPATCH_REVISE = "修改计划";
export const DISPATCH_AUTO_CASCADE =
  "自动级联分发（按待办继续规划并自动分发）";
/** 旧选项文案，不列入 approveSelectOptions；classify 未知值（含本字串）一律 stay。测例用来断言缺席。 */
export const DISPATCH_STAY = "留在规划模式";

/** 批准框当前选项的唯一来源。摘要/注释不得另列一份，以免再出现「写了瘦身、框上还在」。 */
export function approveSelectOptions(
  artefact: PlanArtefact,
  opts?: { lastFailedRunId?: string },
): string[] {
  const options = [approveLabelFor(artefact), DISPATCH_AUTO_CASCADE, DISPATCH_REVISE];
  if (opts?.lastFailedRunId) options.splice(1, 0, DISPATCH_RESUME_LAST);
  return options;
}

import {
  PLAN_HEADLESS_AUTO_DISPATCH_ENV,
  resolveHeadlessDispatchChoice,
} from "./headless.js";
export { PLAN_HEADLESS_AUTO_DISPATCH_ENV, resolveHeadlessDispatchChoice };

/** 选择框取消或未知/旧文案都留在规划模式。仅 APPROVE_PREFIX 与当前选项会分发。 */
export function classifyDispatchChoice(
  choice: string | undefined,
): "dispatch" | "revise" | "stay" | "resume" | "auto-cascade" {
  if (!choice) return "stay";
  if (choice === DISPATCH_RESUME_LAST) return "resume";
  if (choice.startsWith(APPROVE_PREFIX)) return "dispatch";
  if (choice === DISPATCH_REVISE) return "revise";
  if (choice === DISPATCH_AUTO_CASCADE) return "auto-cascade";
  return "stay";
}

/** 记录还在就挡住下一次分发，直到 workflow-result 清掉 activeRunId。记录被删掉则放行。 */
export function activeRunBlocksDispatch(manager: WorkflowManager, runId: string): boolean {
  const live = manager.getRun(runId);
  if (live) {
    return live.status === "running" || live.status === "pending" || live.status === "paused";
  }
  const persisted = manager.listRuns().find((run) => run.runId === runId);
  if (!persisted) return false;
  return persisted.status === "running" || persisted.status === "pending" || persisted.status === "paused";
}

function noteFailedRun(session: PlanSessionState, manager: WorkflowManager, runId: string): void {
  const status =
    manager.getRun(runId)?.status ?? manager.listRuns().find((r) => r.runId === runId)?.status;
  if (status === "failed" || status === "aborted") {
    session.lastFailedRunId = runId;
  }
}

export interface PlanTurnDeps {
  pi: ExtensionAPI;
  readonly session: PlanSessionState | null;
  getManager(): WorkflowManager;
  getCwd(): string;
  getStorage(): WorkflowStorage | undefined;
  exitPlan(ctx: ExtensionContext, notify: string): void;
  persistSession(): void;
}

/** 同轮有可分发 Tasks 时忽略；仅独占行时表示结束规划阶段。 */
export function shouldExitOnPlanComplete(text: string): boolean {
  return /^\s*\[PLAN COMPLETE\]\s*$/m.test(text);
}

/** 整段工作流收工（多轮分发都跑完）；与 [PLAN COMPLETE] 区分。 */
export function shouldExitOnWorkflowComplete(text: string): boolean {
  return /^\s*\[WORKFLOW COMPLETE\]\s*$/m.test(text);
}

/** 无待批 Tasks 时的退出标记：workflow 优先于 plan。 */
export function detectPlanModeExit(text: string): "workflow" | "plan" | null {
  if (shouldExitOnWorkflowComplete(text)) return "workflow";
  if (shouldExitOnPlanComplete(text)) return "plan";
  return null;
}

/** 自动级联分发门闩：有 UI 或 HEADLESS env；store.yolo 须为 true（已过 R-MF1）。 */
export function canYoloAutoDispatch(
  hasUI: boolean,
  yolo: boolean | undefined,
  headlessChoice: ReturnType<typeof resolveHeadlessDispatchChoice> = resolveHeadlessDispatchChoice(),
): boolean {
  if (yolo !== true) return false;
  return hasUI || headlessChoice === "dispatch";
}

export async function runPlanTurn(
  event: AgentEndEvent,
  ctx: ExtensionContext,
  deps: PlanTurnDeps,
): Promise<void> {
  const { pi, exitPlan, persistSession } = deps;

  if (!deps.session) return;
  const session = deps.session;

  const lastAssistant = [...(event.messages as unknown[])].reverse().find(
    (m): m is MinimalMessage & { content: TextBlock[] } => isAssistantMessage(m as MinimalMessage),
  );
  if (!lastAssistant) return;
  const text = getTextContent(lastAssistant.content);

  const interaction: PlanInteraction | undefined = extractPlanInteraction(text);
  if (interaction) {
    const answer = await showPlanInteraction(ctx.ui, interaction, ctx.hasUI);
    const got = answer?.trim();
    session.clarified = true;
    persistSession();
    ctx.ui.notify(
      got
        ? `已收到规划交互回答：${got.length > 60 ? got.slice(0, 60) + "…" : got}`
        : "未收到规划交互回答（取消或无 UI）——模型将直接继续规划。",
      got ? "info" : "warning",
    );
    pi.sendMessage(
      {
        customType: "plan-mode-answer",
        content:
          `User's answer to the planning interaction request:\n${got || "(No answer provided: the user cancelled, or the current environment has no interactive UI — write \`.pi/plans/<planId>/plan.md\` and output Tasks:/Agents:/Script: to continue, or keep asking.)"}`,
        display: false,
      },
      { triggerTurn: true },
    );
    return;
  }

  const plan = extractDispatchPlan(session.task, text);

  // 有 Tasks 时同轮 COMPLETE 标记不退出——优先 sync + 批准 UI。
  // 无 Tasks：[PLAN COMPLETE]=结束规划阶段；[WORKFLOW COMPLETE]=整段分发收工。
  if (!plan || plan.tasks.length === 0) {
    const exitKind = detectPlanModeExit(text);
    if (exitKind === "workflow" || exitKind === "plan") {
      if (session.planId) clearYolo(deps.getCwd(), session.planId);
      exitPlan(
        ctx,
        exitKind === "workflow"
          ? "工作流目标已完成，已退出规划模式。"
          : "规划阶段结束，已退出规划模式。",
      );
      return;
    }
    const lastUser = lastUserMessage(event.messages);
    if (lastUser?.customType === "workflow-result") {
      if (session.activeRunId) {
        noteFailedRun(session, deps.getManager(), session.activeRunId);
        session.activeRunId = undefined;
        persistSession();
      }
      // 自动级联分发：回传先推进 current；随后若 sync 出 Tasks → 自动批（本回合无 Tasks 则仅 refine）。
      if (session.planId) {
        try {
          const meta = loadTodosWithMeta(deps.getCwd(), session.planId);
          if (meta.clearedLegacyYolo) {
            ctx.ui.notify(YOLO_LEGACY_CLEARED_NOTIFY, "warning");
          }
          if (meta.state.yolo) {
            advanceCurrent(deps.getCwd(), session.planId);
            ctx.ui.notify("自动级联分发：已推进；有新 Tasks 将自动批准分发", "info");
          }
        } catch {
          /* 损坏 store：忽略，继续 refine */
        }
      }
      pi.sendMessage(
        { customType: "plan-mode-refine", content: planRefinePrompt(), display: false },
        { triggerTurn: true },
      );
      return;
    }
    // 复杂任务尚未澄清：纠偏，禁止空转。
    if (!session.clarified && needsClarification(session.task)) {
      pi.sendMessage(
        { customType: "plan-mode-refine", content: planClarifyRequiredPrompt(), display: false },
        { triggerTurn: true },
      );
      return;
    }
    return;
  }

  // 有 Tasks 但还没澄清：拦住，先问清。
  if (!session.clarified && needsClarification(session.task)) {
    ctx.ui.notify("任务较复杂：请先 [PLAN ASK] / [PLAN CHOOSE]，澄清后再写 Tasks。", "warning");
    pi.sendMessage(
      { customType: "plan-mode-refine", content: planClarifyRequiredPrompt(), display: false },
      { triggerTurn: true },
    );
    return;
  }

  if (session.activeRunId && activeRunBlocksDispatch(deps.getManager(), session.activeRunId)) {
    ctx.ui.notify(
      `上一轮分发仍在进行（${session.activeRunId}），结果回传前不会再次分发。`,
      "warning",
    );
    return;
  }
  if (session.activeRunId) {
    noteFailedRun(session, deps.getManager(), session.activeRunId);
    session.activeRunId = undefined;
    persistSession();
  }

  // 聊天草稿 → 磁盘产物（唯一真相）；有 UI 时弹出批准框（批准 / 自动级联分发 / 修改；关掉框不分发）。
  const flatReason = flatPathRejectReason(session.planPath);
  if (flatReason) {
    ctx.ui.notify(`同步失败（旧平铺路径）：${flatReason}`, "error");
    return;
  }
  // R-MF1：在 sync（会 loadTodos）前先迁移并通知，避免被 sync 吃掉 cleared 标志
  if (session.planId) {
    try {
      const pre = loadTodosWithMeta(deps.getCwd(), session.planId);
      if (pre.clearedLegacyYolo) {
        ctx.ui.notify(YOLO_LEGACY_CLEARED_NOTIFY, "warning");
      }
    } catch {
      /* 损坏：sync 侧另处理 */
    }
  }
  const existing =
    (session.planId ? loadPlanArtefact(deps.getCwd(), session.planId) : undefined) ??
    (session.planPath ? loadPlanArtefact(deps.getCwd(), session.planPath) : undefined);
  let artefact: PlanArtefact;
  try {
    artefact = syncArtefactFromDispatchPlan(deps.getCwd(), session.task, plan, existing);
  } catch (error) {
    ctx.ui.notify(`同步计划产物失败：${error instanceof Error ? error.message : error}`, "error");
    return;
  }
  bindArtefactToSession(session, artefact);
  persistSession();

  let yolo = false;
  try {
    yolo = loadTodos(deps.getCwd(), artefact.planId).yolo === true;
  } catch {
    yolo = false;
  }

  const approveDeps = {
    pi,
    getManager: deps.getManager,
    getCwd: deps.getCwd,
    getStorage: deps.getStorage,
    persistSession,
  };

  // 自动级联分发自动批（有 UI，或无 UI + HEADLESS）；失败回落弹 select / notify（N1）。
  if (canYoloAutoDispatch(ctx.hasUI, yolo)) {
    ctx.ui.notify(
      `自动级联分发：自动批准 ${artefact.planId}@${artefact.rev}`,
      ctx.hasUI ? "info" : "warning",
    );
    const outcome = await dispatchPinnedArtefact(deps, ctx, session, artefact, {
      issuer: "yolo-auto",
      repopOnDrift: true,
    });
    if (outcome === "dispatched" || outcome === "rev-drift") return;
    if (ctx.hasUI) {
      ctx.ui.notify("自动级联分发失败，请手批或留在规划。", "warning");
      await runExplicitApproveFlow(ctx, session, artefact, approveDeps);
      return;
    }
    ctx.ui.notify(
      `自动级联分发失败。请 /plan approve ${artefact.planId}@${artefact.rev}，或检查 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}。`,
      "error",
    );
    return;
  }

  if (ctx.hasUI) {
    await runExplicitApproveFlow(ctx, session, artefact, approveDeps);
    return;
  }

  // 无头自动批准仅认独立 env（≠ 自动级联分发）。自动级联分发 + 无 UI + 无 env → fail-closed。
  if (resolveHeadlessDispatchChoice() === "dispatch") {
    ctx.ui.notify(
      `无 UI：已按 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1 批准 ${artefact.planId}@${artefact.rev}。`,
      "warning",
    );
    await dispatchPinnedArtefact(deps, ctx, session, artefact, { issuer: "headless-auto" });
    return;
  }

  if (yolo) {
    ctx.ui.notify(
      `自动级联分发已开但无 UI：不会静默批准。请 /plan approve ${artefact.planId}@${artefact.rev}，或设 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`,
      "warning",
    );
    return;
  }

  ctx.ui.notify(formatArtefactReadyNotify(artefact, { headless: true }), "info");
}

/** 无头、未开自动批准时的就绪通知（有 UI 走选择框，不靠这条）。 */
export function formatArtefactReadyNotify(
  artefact: PlanArtefact,
  opts?: { headless?: boolean },
): string {
  const ref = `${artefact.planId}@${artefact.rev}`;
  const base = `产物已就绪 ${ref}（${artefact.path}）。无 UI 或规划模式外：/plan approve ${ref}。`;
  if (opts?.headless) {
    return base + ` 无 UI 默认不分发；要自动批准，请设 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`;
  }
  return base;
}

export interface ExplicitApproveDeps {
  pi: ExtensionAPI;
  getManager(): WorkflowManager;
  getCwd(): string;
  getStorage(): WorkflowStorage | undefined;
  persistSession(): void;
}

/**
 * 批准选择框 + 分发。主路径：每次 Tasks/revise sync 后由 runPlanTurn 调用（自动级联分发关时）。
 * `/plan approve`（无 UI 或模式外）也走这里；无 UI 时直接按当前 rev 分发。
 * 选项只来自 approveSelectOptions；关掉框 / 未知文案不分发。待办看 /plan show、status。
 */
export async function runExplicitApproveFlow(
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  session: PlanSessionState,
  artefact: PlanArtefact,
  deps: ExplicitApproveDeps,
): Promise<void> {
  const { pi, persistSession } = deps;

  const tryResumeLast = async (): Promise<boolean> => {
    const id = session.lastFailedRunId;
    if (!id) return false;
    try {
      const ok = await deps.getManager().resume(id);
      if (ok) {
        session.activeRunId = id;
        persistSession();
        ctx.ui.notify(`已 resume ${id}（journal 可重放已付费片段）。`, "info");
        return true;
      }
      ctx.ui.notify(`无法 resume ${id}。`, "warning");
    } catch (error) {
      ctx.ui.notify(`resume 失败：${error instanceof Error ? error.message : error}`, "error");
    }
    return false;
  };

  const enableAutoCascadeOrAbort = async (): Promise<boolean> => {
    const cwd = deps.getCwd();
    try {
      if (loadTodos(cwd, artefact.planId).yolo === true) return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办拒载，无法开启自动级联分发：${msg}`, "error");
      return false;
    }
    const ok = await confirmEnableYolo(ctx.ui);
    if (!ok) {
      ctx.ui.notify("已取消，自动级联分发仍关。", "info");
      return false;
    }
    try {
      setYolo(cwd, artefact.planId, true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办写入失败：${msg}`, "error");
      return false;
    }
    ctx.ui.notify(
      "已开自动级联分发：回传后推进；有新 Tasks 将自动批准分发（仍 ≠ 无头 env）。",
      "warning",
    );
    return true;
  };

  let choice: string | undefined;
  if (ctx.hasUI) {
    const options = approveSelectOptions(artefact, {
      lastFailedRunId: session.lastFailedRunId,
    });
    choice = await ctx.ui.select(
      `${formatApproveSummary(artefact)}\n\n钉住当前 rev；改完会再弹。`,
      options,
    );
  } else {
    choice = approveLabelFor(artefact);
  }

  const kind = classifyDispatchChoice(choice);
  if (kind === "resume") {
    await tryResumeLast();
    return;
  }
  if (kind === "revise") {
    if (ctx.hasUI) {
      const refinement = await ctx.ui.editor(
        "修改计划（作为补充指令发回；也可直接改 .pi/plans/<id>/plan.md）：",
        "",
      );
      if (refinement?.trim()) {
        pi.sendMessage(
          { customType: "plan-mode-refine", content: refinement.trim(), display: false },
          { triggerTurn: true },
        );
      }
    }
    return;
  }
  if (kind === "auto-cascade") {
    const enabled = await enableAutoCascadeOrAbort();
    if (!enabled) return;
  } else if (kind === "dispatch") {
    if (ctx.hasUI && !matchesApprovedRef(choice, artefact)) {
      ctx.ui.notify("批准已过期或文案不匹配：请重新选择当前 planId@rev。", "warning");
      return;
    }
  } else {
    return;
  }

  await dispatchPinnedArtefact(
    { ...deps, pi: deps.pi },
    ctx,
    session,
    artefact,
    { issuer: "user-approve", repopOnDrift: true },
  );
}

/** @returns dispatched | rev-drift（已绑定最新、未分发） | failed */
async function dispatchPinnedArtefact(
  deps: {
    pi?: ExtensionAPI;
    getManager(): WorkflowManager;
    getCwd(): string;
    getStorage(): WorkflowStorage | undefined;
    persistSession(): void;
  },
  ctx: Pick<ExtensionContext, "ui" | "hasUI">,
  session: PlanSessionState,
  artefact: PlanArtefact,
  options?: {
    issuer?: "user-approve" | "headless-auto" | "yolo-auto" | "cascade";
    repopOnDrift?: boolean;
  },
): Promise<"dispatched" | "rev-drift" | "failed"> {
  const latest = loadPlanArtefact(deps.getCwd(), artefact.planId) ?? artefact;
  // issuer 不豁免 rev：漂移则拒绝静默批，改弹 UI 重批。
  if (latest.rev !== artefact.rev) {
    ctx.ui.notify(
      `计划已变为 ${latest.planId}@${latest.rev}（批准时是 @${artefact.rev}）。请再批准一次。`,
      "warning",
    );
    bindArtefactToSession(session, latest);
    deps.persistSession();
    if (options?.repopOnDrift !== false && ctx.hasUI && deps.pi) {
      await runExplicitApproveFlow(ctx, session, latest, {
        pi: deps.pi,
        getManager: deps.getManager,
        getCwd: deps.getCwd,
        getStorage: deps.getStorage,
        persistSession: deps.persistSession,
      });
    }
    return "rev-drift";
  }
  const runId = await startPlanDispatch(deps, ctx, session, latest, options);
  return runId ? "dispatched" : "failed";
}

function lastUserMessage(messages: unknown[]): { customType?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; customType?: string };
    if (m?.role === "assistant") continue;
    return m;
  }
  return undefined;
}
