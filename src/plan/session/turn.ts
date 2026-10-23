/**
 * agent_end 回合引擎：完成 / 澄清 / 同步产物。
 * 每次 sync 出可批准产物后：默认有 UI 再弹批准选择框；级联与分发权限均开时自动再批（issuer auto-dispatch）。
 * `/plan approve` 为无 UI / 规划模式外入口。两闸 ≠ HEADLESS：无 UI 仍须 env。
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
  clearGates,
  confirmEnableAutoCascade,
  confirmEnableCascade,
  confirmEnableDispatchPerm,
  loadTodos,
  loadTodosWithMeta,
  setCascade,
  setDispatchPerm,
  setGates,
  YOLO_LEGACY_CLEARED_NOTIFY,
  YOLO_V2_MIGRATED_NOTIFY,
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
/** 关级联时：开启级联（弱确认；本轮一并分发）。 */
export const DISPATCH_ENABLE_CASCADE = "开启级联（每轮仍确认分发）";
/** 关级联时：联开两闸（强确认；本轮一并分发）。 */
export const DISPATCH_ENABLE_CASCADE_AND_AUTO = "开启级联并允许自动分发";
/** 已开级联且未开分发权限：仅开分发权限（强确认；本轮一并分发）。 */
export const DISPATCH_ENABLE_AUTO = "允许自动分发";
/**
 * 旧单一危险项文案；不列入 approveSelectOptions；classify → stay。
 * 测例可断言缺席。
 */
export const DISPATCH_AUTO_CASCADE =
  "自动级联分发（按待办继续规划并自动分发）";
/** 旧选项文案，不列入 approveSelectOptions；classify 未知值（含本字串）一律 stay。测例用来断言缺席。 */
export const DISPATCH_STAY = "留在规划模式";

export const APPROVE_CASCADE_OPEN_SUFFIX = "（级联已开）";

/** 批准框当前选项的唯一来源。摘要/注释不得另列一份，以免再出现「写了瘦身、框上还在」。 */
export function approveSelectOptions(
  artefact: PlanArtefact,
  opts?: { lastFailedRunId?: string; cascade?: boolean; dispatchPerm?: boolean },
): string[] {
  const cascade = opts?.cascade === true;
  const dispatchPerm = cascade && opts?.dispatchPerm === true;
  const approveLabel = cascade && !dispatchPerm
    ? `${approveLabelFor(artefact)}${APPROVE_CASCADE_OPEN_SUFFIX}`
    : approveLabelFor(artefact);
  const options = [approveLabel];
  if (opts?.lastFailedRunId) options.push(DISPATCH_RESUME_LAST);
  if (!cascade) {
    options.push(DISPATCH_ENABLE_CASCADE, DISPATCH_ENABLE_CASCADE_AND_AUTO);
  } else if (!dispatchPerm) {
    options.push(DISPATCH_ENABLE_AUTO);
  }
  options.push(DISPATCH_REVISE);
  return options;
}

import {
  PLAN_HEADLESS_AUTO_DISPATCH_ENV,
  resolveHeadlessDispatchChoice,
} from "./headless.js";
export { PLAN_HEADLESS_AUTO_DISPATCH_ENV, resolveHeadlessDispatchChoice };

export type DispatchChoiceKind =
  | "dispatch"
  | "revise"
  | "stay"
  | "resume"
  | "enable-cascade"
  | "enable-cascade-and-auto"
  | "enable-auto";

/** 选择框取消或未知/旧文案都留在规划模式。仅 APPROVE_PREFIX 与当前选项会分发。 */
export function classifyDispatchChoice(choice: string | undefined): DispatchChoiceKind {
  if (!choice) return "stay";
  if (choice === DISPATCH_RESUME_LAST) return "resume";
  if (choice.startsWith(APPROVE_PREFIX)) return "dispatch";
  if (choice === DISPATCH_REVISE) return "revise";
  if (choice === DISPATCH_ENABLE_CASCADE) return "enable-cascade";
  if (choice === DISPATCH_ENABLE_CASCADE_AND_AUTO) return "enable-cascade-and-auto";
  if (choice === DISPATCH_ENABLE_AUTO) return "enable-auto";
  // 旧 DISPATCH_AUTO_CASCADE 等未知文案 → stay（fail-closed）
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

/**
 * 自动批门闩：cascade∧dispatchPerm，且 hasUI === true 或 HEADLESS。
 * null/undefined/缺省一律不当有 UI（MF1）。
 */
export function canAutoDispatch(
  hasUI: boolean | undefined | null,
  cascade: boolean | undefined,
  dispatchPerm: boolean | undefined,
  headlessChoice: ReturnType<typeof resolveHeadlessDispatchChoice> = resolveHeadlessDispatchChoice(),
): boolean {
  if (cascade !== true || dispatchPerm !== true) return false;
  return hasUI === true || headlessChoice === "dispatch";
}

/** @deprecated 用 canAutoDispatch */
export function canYoloAutoDispatch(
  hasUI: boolean,
  yolo: boolean | undefined,
  headlessChoice: ReturnType<typeof resolveHeadlessDispatchChoice> = resolveHeadlessDispatchChoice(),
): boolean {
  return canAutoDispatch(hasUI, yolo, yolo, headlessChoice);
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
      if (session.planId) clearGates(deps.getCwd(), session.planId);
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
      // 级联：回传先推进 current；自动批另看分发权限（本回合无 Tasks 则仅 refine）。
      if (session.planId) {
        try {
          const meta = loadTodosWithMeta(deps.getCwd(), session.planId);
          if (meta.clearedLegacyYolo) {
            ctx.ui.notify(YOLO_LEGACY_CLEARED_NOTIFY, "warning");
          } else if (meta.migratedYoloToGates) {
            ctx.ui.notify(YOLO_V2_MIGRATED_NOTIFY, "info");
          }
          if (meta.state.cascade === true) {
            advanceCurrent(deps.getCwd(), session.planId);
            const auto = meta.state.dispatchPerm === true;
            ctx.ui.notify(
              auto
                ? "级联：已推进；有新 Tasks 将自动批准分发"
                : "级联：已推进；有新 Tasks 仍须确认分发",
              "info",
            );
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

  // 聊天草稿 → 磁盘产物（唯一真相）；有 UI 时弹出批准框（批准 / 开启级联·分发权限 / 修改；关掉框不分发）。
  const flatReason = flatPathRejectReason(session.planPath);
  if (flatReason) {
    ctx.ui.notify(`同步失败（旧平铺路径）：${flatReason}`, "error");
    return;
  }
  // 迁移：在 sync（会 loadTodos）前先迁移并通知，避免被 sync 吃掉标志
  if (session.planId) {
    try {
      const pre = loadTodosWithMeta(deps.getCwd(), session.planId);
      if (pre.clearedLegacyYolo) {
        ctx.ui.notify(YOLO_LEGACY_CLEARED_NOTIFY, "warning");
      } else if (pre.migratedYoloToGates) {
        ctx.ui.notify(YOLO_V2_MIGRATED_NOTIFY, "info");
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

  let cascade = false;
  let dispatchPerm = false;
  try {
    const todos = loadTodos(deps.getCwd(), artefact.planId);
    cascade = todos.cascade === true;
    dispatchPerm = todos.dispatchPerm === true;
  } catch {
    cascade = false;
    dispatchPerm = false;
  }

  const approveDeps = {
    pi,
    getManager: deps.getManager,
    getCwd: deps.getCwd,
    getStorage: deps.getStorage,
    persistSession,
  };

  // 两闸自动批（hasUI===true，或 HEADLESS）；issuer 恒 auto-dispatch。失败回落弹 select / notify。
  if (canAutoDispatch(ctx.hasUI, cascade, dispatchPerm)) {
    ctx.ui.notify(
      `自动分发：自动批准 ${artefact.planId}@${artefact.rev}`,
      ctx.hasUI === true ? "info" : "warning",
    );
    const outcome = await dispatchPinnedArtefact(deps, ctx, session, artefact, {
      issuer: "auto-dispatch",
      repopOnDrift: true,
    });
    if (outcome === "dispatched" || outcome === "rev-drift") return;
    if (ctx.hasUI === true) {
      ctx.ui.notify("自动分发失败，请手批或留在规划。", "warning");
      await runExplicitApproveFlow(ctx, session, artefact, approveDeps);
      return;
    }
    ctx.ui.notify(
      `自动分发失败。请 /plan approve ${artefact.planId}@${artefact.rev}，或检查 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}。`,
      "error",
    );
    return;
  }

  if (ctx.hasUI === true) {
    await runExplicitApproveFlow(ctx, session, artefact, approveDeps);
    return;
  }

  // 两闸未开 + HEADLESS → headless-auto（不算 /workflows run 已批准）。
  if (resolveHeadlessDispatchChoice() === "dispatch") {
    ctx.ui.notify(
      `无 UI：已按 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1 批准 ${artefact.planId}@${artefact.rev}。`,
      "warning",
    );
    await dispatchPinnedArtefact(deps, ctx, session, artefact, { issuer: "headless-auto" });
    return;
  }

  if (cascade && dispatchPerm) {
    ctx.ui.notify(
      `分发权限已开但无 UI：不会静默批准。请 /plan approve ${artefact.planId}@${artefact.rev}，或设 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`,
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
 * 批准选择框 + 分发。主路径：每次 Tasks/revise sync 后由 runPlanTurn 调用（未开自动批时）。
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

  const loadGatesOrAbort = ():
    | { ok: true; cascade: boolean; dispatchPerm: boolean }
    | { ok: false } => {
    try {
      const s = loadTodos(deps.getCwd(), artefact.planId);
      return { ok: true, cascade: s.cascade === true, dispatchPerm: s.dispatchPerm === true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办拒载，无法切换闸：${msg}`, "error");
      return { ok: false };
    }
  };

  const enableCascadeOrAbort = async (): Promise<boolean> => {
    if (!loadGatesOrAbort().ok) return false;
    const ok = await confirmEnableCascade(ctx.ui);
    if (!ok) {
      ctx.ui.notify("已取消，级联仍关。", "info");
      return false;
    }
    try {
      setCascade(deps.getCwd(), artefact.planId, true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办写入失败：${msg}`, "error");
      return false;
    }
    ctx.ui.notify("已开级联：回传后推进；每轮仍确认分发。", "info");
    return true;
  };

  const enableDispatchPermOrAbort = async (): Promise<boolean> => {
    const gates = loadGatesOrAbort();
    if (!gates.ok) return false;
    if (!gates.cascade) {
      ctx.ui.notify("须先开启级联，才能允许自动分发。", "warning");
      return false;
    }
    const ok = await confirmEnableDispatchPerm(ctx.ui);
    if (!ok) {
      ctx.ui.notify("已取消，分发权限仍关。", "info");
      return false;
    }
    try {
      setDispatchPerm(deps.getCwd(), artefact.planId, true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办写入失败：${msg}`, "error");
      return false;
    }
    ctx.ui.notify(
      "已允许自动分发：有新 Tasks 将跳过批准框自动 materialize/start（仍 ≠ 无头 env）。",
      "warning",
    );
    return true;
  };

  const enableBothOrAbort = async (): Promise<boolean> => {
    if (!loadGatesOrAbort().ok) return false;
    const ok = await confirmEnableAutoCascade(ctx.ui);
    if (!ok) {
      ctx.ui.notify("已取消，两闸仍关。", "info");
      return false;
    }
    try {
      setGates(deps.getCwd(), artefact.planId, { cascade: true, dispatchPerm: true });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`待办写入失败：${msg}`, "error");
      return false;
    }
    ctx.ui.notify(
      "已开级联并允许自动分发：回传后推进；有新 Tasks 将自动批准分发（仍 ≠ 无头 env）。",
      "warning",
    );
    return true;
  };

  let choice: string | undefined;
  if (ctx.hasUI === true) {
    const gates = loadGatesOrAbort();
    const cascade = gates.ok ? gates.cascade : false;
    const dispatchPerm = gates.ok ? gates.dispatchPerm : false;
    const options = approveSelectOptions(artefact, {
      lastFailedRunId: session.lastFailedRunId,
      cascade,
      dispatchPerm,
    });
    const hint =
      cascade && dispatchPerm
        ? "分发权限开：关请 /plan dispatch-perm off"
        : "钉住当前 rev；改完会再弹。";
    choice = await ctx.ui.select(`${formatApproveSummary(artefact)}\n\n${hint}`, options);
  } else {
    choice = approveLabelFor(artefact);
  }

  const kind = classifyDispatchChoice(choice);
  if (kind === "resume") {
    await tryResumeLast();
    return;
  }
  if (kind === "revise") {
    if (ctx.hasUI === true) {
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
  if (kind === "enable-cascade") {
    if (!(await enableCascadeOrAbort())) return;
  } else if (kind === "enable-cascade-and-auto") {
    if (!(await enableBothOrAbort())) return;
  } else if (kind === "enable-auto") {
    if (!(await enableDispatchPermOrAbort())) return;
  } else if (kind === "dispatch") {
    if (ctx.hasUI === true && !matchesApprovedRef(choice, artefact)) {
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
    issuer?: "user-approve" | "headless-auto" | "yolo-auto" | "cascade" | "auto-dispatch";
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
    if (options?.repopOnDrift !== false && ctx.hasUI === true && deps.pi) {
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
