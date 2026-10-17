/**
 * agent_end 回合引擎：完成 / 澄清 / 同步产物。
 * 每次 sync 出可批准产物后：有 UI 再弹批准选择框（主路径）；选 stay/revise 可继续改，
 * 下一轮产物更新会再弹。`/plan approve` 仅为无 UI / 模式外备份，与选择框同套分发。
 * [PLAN COMPLETE] = 结束规划阶段；[WORKFLOW COMPLETE] = 整段分发收工。有 Tasks 同轮优先 sync+UI。
 * 级联(A)：回传后继续规划并再弹批准——不因 cascade 静默自动批；rev 漂移不豁免。
 *
 * plan 不另起运行时：批准只是把版本化产物交进管理器。
 */

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import {
  APPROVE_PREFIX,
  DISPATCH_OPEN_TODOS,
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
import { advanceCurrent, clearYolo, loadTodos, showTodosPanel, syncTodosFromTasks } from "../todos/index.js";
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

export const DISPATCH_NOW = "立即分发（本轮）"; // 兼容旧测试文案；有 UI 时不再展示
export const DISPATCH_CASCADE = "级联（结果回传后继续规划并再弹批准）";
export const DISPATCH_STAY = "留在规划模式";
export const DISPATCH_REVISE = "修改计划";

import {
  PLAN_HEADLESS_AUTO_DISPATCH_ENV,
  resolveHeadlessDispatchChoice,
} from "./headless.js";
export { PLAN_HEADLESS_AUTO_DISPATCH_ENV, resolveHeadlessDispatchChoice };


/** 选择框取消或未知返回值都留在规划模式。 */
export function classifyDispatchChoice(
  choice: string | undefined,
): "dispatch" | "cascade" | "revise" | "stay" | "resume" | "todos" {
  if (!choice) return "stay";
  if (choice === DISPATCH_RESUME_LAST) return "resume";
  if (choice === DISPATCH_OPEN_TODOS) return "todos";
  if (choice.startsWith(APPROVE_PREFIX)) return "dispatch";
  if (choice === DISPATCH_NOW) return "dispatch"; // 无头/旧路径
  if (choice === DISPATCH_CASCADE) return "cascade";
  if (choice === DISPATCH_REVISE) return "revise";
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
      // MF2：yolo 仅推进 current + 规划提示；永不自动批准 / materialize。
      if (session.planId) {
        try {
          const todos = loadTodos(deps.getCwd(), session.planId);
          if (todos.yolo) {
            advanceCurrent(deps.getCwd(), session.planId);
            ctx.ui.notify("yolo：已推进到下一项待办（仍须批准分发，不会自动批）。", "info");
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

  // 聊天草稿 → 磁盘产物（唯一真相）；有 UI 时弹出批准选择框（可留在规划继续改）。
  const flatReason = flatPathRejectReason(session.planPath);
  if (flatReason) {
    ctx.ui.notify(`同步失败（旧平铺路径）：${flatReason}`, "error");
    return;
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

  // 级联(A)：不静默自动批——与无级联一样弹 UI / 走 headless env / 通知。
  // cascade 只表示回传后仍留在规划并期待再弹批准。
  if (ctx.hasUI) {
    await runExplicitApproveFlow(ctx, session, artefact, {
      pi,
      getManager: deps.getManager,
      getCwd: deps.getCwd,
      getStorage: deps.getStorage,
      persistSession,
    });
    return;
  }

  // 无头自动批准仅认独立 env（≠ cascade）。cascade + 无 UI + 无 env → fail-closed。
  if (resolveHeadlessDispatchChoice() === "dispatch") {
    ctx.ui.notify(
      `无 UI：已按 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1 批准 ${artefact.planId}@${artefact.rev}。`,
      "warning",
    );
    await dispatchPinnedArtefact(deps, ctx, session, artefact, { issuer: "headless-auto" });
    return;
  }

  if (session.cascade) {
    ctx.ui.notify(
      `级联已开但无 UI：不会静默批准。请 /plan approve ${artefact.planId}@${artefact.rev}，或设 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`,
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
  const base = `产物已就绪 ${ref}（${artefact.path}）。备份：/plan approve ${ref}。`;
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
 * 批准选择框 + 分发。主路径：每次 Tasks/revise sync 后由 runPlanTurn 调用。
 * 备份：`/plan approve`（无 UI 或模式外）也走这里；无 UI 时直接按当前 rev 分发。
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

  let choice: string | undefined;
  if (ctx.hasUI) {
    const options = [
      approveLabelFor(artefact),
      DISPATCH_CASCADE,
      DISPATCH_OPEN_TODOS,
      DISPATCH_STAY,
      DISPATCH_REVISE,
    ];
    if (session.lastFailedRunId) options.splice(1, 0, DISPATCH_RESUME_LAST);
    choice = await ctx.ui.select(
      `${formatApproveSummary(artefact, deps.getCwd())}\n\n钉住当前 rev；改完会再弹。可选留在规划/修改。`,
      options,
    );
  } else {
    choice = approveLabelFor(artefact);
  }

  const kind = classifyDispatchChoice(choice);
  if (kind === "todos") {
    // MF3：关面板后必须再入批准 select；面板期 rev 漂移 → notify + 绑最新再弹；不自动 dispatch。
    const enteredRev = artefact.rev;
    const cwd = deps.getCwd();
    await showTodosPanel(ctx.ui, cwd, artefact.planId, ctx.hasUI);
    if (!ctx.hasUI) {
      ctx.ui.notify(`无 UI：请用 /plan approve ${artefact.planId}@${artefact.rev}（不会自动批准）。`, "warning");
      return;
    }
    const doc = loadPlanArtefact(cwd, artefact.planId);
    if (!doc) {
      ctx.ui.notify(`核对待办后无法加载计划 ${artefact.planId}。`, "error");
      return;
    }
    if (doc.rev !== enteredRev) {
      ctx.ui.notify(
        `契约 rev 已变（${enteredRev}→${doc.rev}），已绑定最新。`,
        "warning",
      );
      try {
        syncTodosFromTasks(cwd, doc.planId, doc.rev, doc.tasks);
      } catch {
        ctx.ui.notify("待办相对契约对齐失败（摘要警告，不阻断批准）。", "warning");
      }
      bindArtefactToSession(session, doc);
      persistSession();
      await runExplicitApproveFlow(ctx, session, doc, deps);
      return;
    }
    await runExplicitApproveFlow(ctx, session, doc, deps);
    return;
  }
  if (kind === "resume") {
    await tryResumeLast();
    return;
  }
  if (kind === "cascade") {
    // A：打开级联并批准本轮；后续轮次再弹 UI，不静默批。
    session.cascade = true;
    persistSession();
  } else if (kind === "revise") {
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

/** @returns dispatched | rev-drift（已绑定最新、未分发） */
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
  options?: { issuer?: "user-approve" | "headless-auto" | "cascade"; repopOnDrift?: boolean },
): Promise<"dispatched" | "rev-drift" | "failed"> {
  const latest = loadPlanArtefact(deps.getCwd(), artefact.planId) ?? artefact;
  // 级联亦不豁免 rev：漂移则拒绝静默批，改弹 UI 重批。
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
