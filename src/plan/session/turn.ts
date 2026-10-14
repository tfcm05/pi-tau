/**
 * agent_end 回合引擎：完成 / 澄清 / 同步产物 / 按 planId@rev 批准 /
 * materialize → saved → WorkflowManager。
 *
 * plan 不另起运行时：批准只是把版本化产物交进管理器。
 */

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { createWebTools } from "../../workflow/patterns/research/index.js";
import {
  APPROVE_PREFIX,
  DISPATCH_OPEN_TODOS,
  DISPATCH_RESUME_LAST,
  approveLabelFor,
  formatApproveSummary,
  formatTodosChecklist,
  loadPlanArtefact,
  matchesApprovedRef,
  materializePlan,
  needsClarification,
  syncArtefactFromDispatchPlan,
  type PlanArtefact,
} from "../artefact/index.js";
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
export const DISPATCH_CASCADE = "自动级联分发（后续轮次直接分发）";
export const DISPATCH_STAY = "留在规划模式";
export const DISPATCH_REVISE = "修改计划";

/** 无 UI 时若要自动分发，显式设置此环境变量为 1/true/yes/on。默认留在规划模式。 */
export const PLAN_HEADLESS_AUTO_DISPATCH_ENV = "PI_PLAN_HEADLESS_AUTO_DISPATCH";

/**
 * 无交互 UI 时的分发策略。默认 stay，避免无头环境静默 DISPATCH_NOW。
 * 仅当 PI_PLAN_HEADLESS_AUTO_DISPATCH 为 1/true/yes/on 时才 dispatch。
 */
export function resolveHeadlessDispatchChoice(
  env: NodeJS.Dict<string> | Record<string, string | undefined> = process.env,
): "dispatch" | "stay" {
  const raw = String(env[PLAN_HEADLESS_AUTO_DISPATCH_ENV] ?? "").trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return "dispatch";
  return "stay";
}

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

function bindArtefactToSession(session: PlanSessionState, doc: PlanArtefact): void {
  session.planId = doc.planId;
  session.planPath = doc.path;
  session.planRev = doc.rev;
}

async function dispatchPackage(
  deps: PlanTurnDeps,
  ctx: ExtensionContext,
  session: PlanSessionState,
  doc: PlanArtefact,
): Promise<void> {
  const storage = deps.getStorage();
  if (!storage) {
    ctx.ui.notify("无法分发：未配置 saved 工作流存储。", "error");
    return;
  }
  let pack;
  try {
    pack = materializePlan(doc);
  } catch (error) {
    ctx.ui.notify(`物化计划失败：${error instanceof Error ? error.message : error}`, "error");
    return;
  }

  try {
    storage.save({
      name: pack.savedName,
      description: pack.description,
      script: pack.script,
    });
  } catch (error) {
    ctx.ui.notify(`写入 saved「${pack.savedName}」失败：${error instanceof Error ? error.message : error}`, "error");
    return;
  }

  const exec: Parameters<WorkflowManager["startInBackground"]>[2] = {};
  if (pack.tokenBudget != null) exec.tokenBudget = pack.tokenBudget;
  if (pack.maxAgents != null) exec.maxAgents = pack.maxAgents;
  if (pack.toolset === "web-research") {
    exec.toolset = "web-research";
    exec.tools = [...createCodingTools(deps.getCwd()), ...createWebTools()];
  }

  try {
    const { runId } = deps.getManager().startInBackground(pack.script, pack.args, exec);
    session.activeRunId = runId;
    session.savedName = pack.savedName;
    session.round += 1;
    bindArtefactToSession(session, doc);
    deps.persistSession();
    ctx.ui.notify(
      `已批准 ${pack.planRef.planId}@${pack.planRef.rev} → saved「${pack.savedName}」→ 运行 ${runId}（第 ${session.round} 轮）。结果回传后继续规划；全部完成输出 [PLAN COMPLETE]，或 /plan off。失败可用「重跑上一轮」或 /workflows resume。`,
      "info",
    );
  } catch (error) {
    ctx.ui.notify(`分发启动失败：${error instanceof Error ? error.message : error}`, "error");
  }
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

  if (/^\s*\[PLAN COMPLETE\]\s*$/m.test(text)) {
    exitPlan(ctx, "规划分发完成，已退出规划模式。");
    return;
  }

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
          `User's answer to the planning interaction request:\n${got || "(No answer provided: the user cancelled, or the current environment has no interactive UI — write \`.pi/plans/<planId>.md\` and output Tasks:/Agents:/Script: to continue, or keep asking.)"}`,
        display: false,
      },
      { triggerTurn: true },
    );
    return;
  }

  const plan = extractDispatchPlan(session.task, text);

  if (!plan || plan.tasks.length === 0) {
    const lastUser = lastUserMessage(event.messages);
    if (lastUser?.customType === "workflow-result") {
      if (session.activeRunId) {
        noteFailedRun(session, deps.getManager(), session.activeRunId);
        session.activeRunId = undefined;
        persistSession();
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

  // 聊天草稿 → 磁盘产物（唯一真相），然后按 planId@rev 批准。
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

  if (!session.cascade) {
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
        `${formatApproveSummary(artefact)}\n\n批准即写入 saved 并启动 WorkflowManager。钉住的是当前 rev——改文件后请再走一轮。`,
        options,
      );
    } else if (resolveHeadlessDispatchChoice() === "dispatch") {
      choice = approveLabelFor(artefact);
      ctx.ui.notify(
        `无 UI：已按 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1 批准 ${artefact.planId}@${artefact.rev}。`,
        "warning",
      );
    } else {
      ctx.ui.notify(
        `无 UI：默认留在规划模式。产物已写 ${artefact.path}（${artefact.planId}@${artefact.rev}）。自动分发请设 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`,
        "info",
      );
      return;
    }

    const kind = classifyDispatchChoice(choice);
    if (kind === "todos") {
      ctx.ui.notify(formatTodosChecklist(artefact), "info");
      return;
    }
    if (kind === "resume") {
      await tryResumeLast();
      return;
    }
    if (kind === "cascade") {
      session.cascade = true;
      persistSession();
      // 级联：本轮也按当前 rev 分发一次。
    } else if (kind === "revise") {
      if (ctx.hasUI) {
        const refinement = await ctx.ui.editor("修改计划（作为补充指令发回；也可直接改 .pi/plans 文件）：", "");
        if (refinement?.trim()) {
          pi.sendMessage(
            { customType: "plan-mode-refine", content: refinement.trim(), display: false },
            { triggerTurn: true },
          );
          return;
        }
      }
      return;
    } else if (kind === "dispatch") {
      // 有 UI 时必须命中当前 planId@rev，防止静默/过期批准。
      if (ctx.hasUI && !matchesApprovedRef(choice, artefact)) {
        ctx.ui.notify("批准已过期或文案不匹配：请重新选择当前 planId@rev。", "warning");
        return;
      }
    } else {
      return;
    }
  }

  // cascade / 已批准：再读盘，防止批准后文件被改。
  const latest = loadPlanArtefact(deps.getCwd(), artefact.planId) ?? artefact;
  if (!session.cascade && ctx.hasUI && latest.rev !== artefact.rev) {
    ctx.ui.notify(
      `计划已变为 ${latest.planId}@${latest.rev}（批准时是 @${artefact.rev}）。请再批准一次。`,
      "warning",
    );
    bindArtefactToSession(session, latest);
    persistSession();
    return;
  }
  await dispatchPackage(deps, ctx, session, latest);
}

function lastUserMessage(messages: unknown[]): { customType?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; customType?: string };
    if (m?.role === "assistant") continue;
    return m;
  }
  return undefined;
}
