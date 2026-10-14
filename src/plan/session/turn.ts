/**
 * agent_end 回合引擎：每轮结束时判定下一步——[PLAN COMPLETE] 收尾、
 * [PLAN ASK]/[PLAN CHOOSE] 收集回答、无任务时用回传结果驱动 refine，其余情况
 * 解析计划并后台分发。
 *
 * 跨回合存活的状态与宿主回调一律经 `deps` 存取；本模块不含注册逻辑，
 * 注册器（register.ts）只做薄接线。
 */

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { resolveWorkflowInvocation } from "../../workflow/patterns/builtin.js";
import { type PlanInteraction, showPlanInteraction } from "../ui.js";
import {
  extractDispatchPlan,
  extractPlanInteraction,
  getTextContent,
  isAssistantMessage,
  type MinimalMessage,
  type TextBlock,
} from "../parse/parse.js";
import { planRefinePrompt } from "../parse/prompts.js";
import { buildDispatchArgs, parseScriptLine } from "../parse/dispatch.js";
import type { PlanSessionState } from "./persist.js";

export const DISPATCH_NOW = "立即分发（本轮）";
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

/** 选择框取消或未知返回值都留在规划模式，只有明确的两项才会分发。 */
export function classifyDispatchChoice(
  choice: string | undefined,
): "dispatch" | "cascade" | "revise" | "stay" {
  if (choice === DISPATCH_NOW) return "dispatch";
  if (choice === DISPATCH_CASCADE) return "cascade";
  if (choice === DISPATCH_REVISE) return "revise";
  return "stay";
}

/** 记录还在就挡住下一次分发，直到 workflow-result 清掉 activeRunId。记录被删掉则放行。 */
export function activeRunBlocksDispatch(manager: WorkflowManager, runId: string): boolean {
  if (manager.getRun(runId)) return true;
  return manager.listRuns().some((run) => run.runId === runId);
}

/**
 * 回合引擎的宿主环境。会话状态是注册器里的可变绑定，
 * 因此以取值器传入——每轮读到的都是调用当刻的值，而不是快照。
 */
export interface PlanTurnDeps {
  pi: ExtensionAPI;
  readonly session: PlanSessionState | null;
  getManager(): WorkflowManager;
  getCwd(): string;
  getStorage(): WorkflowStorage | undefined;
  exitPlan(ctx: ExtensionContext, notify: string): void;
  persistSession(): void;
}

export async function runPlanTurn(
  event: AgentEndEvent,
  ctx: ExtensionContext,
  deps: PlanTurnDeps,
): Promise<void> {
  const { pi, exitPlan, persistSession } = deps;

  if (!deps.session) return;
  // 收窄为本地绑定：原实现靠闭包变量收窄，而取值器是属性，跨 await 后不再保持。
  const session = deps.session;

  const lastAssistant = [...(event.messages as unknown[])].reverse().find(
    (m): m is MinimalMessage & { content: TextBlock[] } => isAssistantMessage(m as MinimalMessage),
  );
  if (!lastAssistant) return;
  const text = getTextContent(lastAssistant.content);

  // 模型用专用的标记行来关闭循环。
  if (/^\s*\[PLAN COMPLETE\]\s*$/m.test(text)) {
    exitPlan(ctx, "规划分发完成，已退出规划模式。");
    return;
  }

  // 用户交互请求：模型输出 [PLAN ASK]（澄清提问）或 [PLAN CHOOSE]
  // （方案选择面板）时，弹 UI 收集回答/选择并回传，模型基于回答继续
  // 规划。交互请求独占一轮（取代当轮 Tasks），用户取消或环境无 UI 时
  // 也回传提示，避免模型停留在交互状态。
  const interaction: PlanInteraction | undefined = extractPlanInteraction(text);
  if (interaction) {
    const answer = await showPlanInteraction(ctx.ui, interaction, ctx.hasUI);
    const got = answer?.trim();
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
          `User's answer to the planning interaction request:\n${got || "(No answer provided: the user cancelled, or the current environment has no interactive UI — output a Tasks:/Agents:/Script: plan and dispatch directly, or continue planning.)"}`,
        display: false,
      },
      { triggerTurn: true },
    );
    return;
  }

  const plan = extractDispatchPlan(session.task, text);

  if (!plan || plan.tasks.length === 0) {
    // 本轮没有任务列表。若由回传的工作流结果驱动，就提示模型基于该结果继续规划。
    // 先清掉 activeRunId，结果已经回来，下一轮才允许再分发。
    const lastUser = lastUserMessage(event.messages);
    if (lastUser?.customType === "workflow-result") {
      if (session.activeRunId) {
        session.activeRunId = undefined;
        persistSession();
      }
      pi.sendMessage(
        { customType: "plan-mode-refine", content: planRefinePrompt(), display: false },
        { triggerTurn: true },
      );
      return;
    }
    return; // 安静地留在规划模式。
  }

  if (session.activeRunId && activeRunBlocksDispatch(deps.getManager(), session.activeRunId)) {
    ctx.ui.notify(
      `上一轮分发仍在进行（${session.activeRunId}），结果回传前不会再次分发。`,
      "warning",
    );
    return;
  }

  const taskList = plan.tasks.map((t, i) => `${i + 1}. ${t.description}`).join("\n");
  if (!session.cascade) {
    let choice: string | undefined;
    if (ctx.hasUI) {
      choice = await ctx.ui.select(`计划就绪（第 ${session.round + 1} 轮，${plan.tasks.length} 个任务，脚本 ${plan.script}）：\n${taskList}\n\n下一步？`, [
        DISPATCH_NOW,
        DISPATCH_CASCADE,
        DISPATCH_STAY,
        DISPATCH_REVISE,
      ]);
    } else if (resolveHeadlessDispatchChoice() === "dispatch") {
      choice = DISPATCH_NOW;
      ctx.ui.notify(
        `无 UI：已按 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1 自动分发本轮。`,
        "warning",
      );
    } else {
      ctx.ui.notify(
        `无 UI：默认留在规划模式（不自动分发）。需要自动分发时设置环境变量 ${PLAN_HEADLESS_AUTO_DISPATCH_ENV}=1。`,
        "info",
      );
      return;
    }
    const kind = classifyDispatchChoice(choice);
    if (kind === "cascade") {
      session.cascade = true;
      persistSession();
    } else if (kind === "revise") {
      if (ctx.hasUI) {
        const refinement = await ctx.ui.editor("修改计划（作为补充指令发回）:", "");
        if (refinement?.trim()) {
          pi.sendMessage({ customType: "plan-mode-refine", content: refinement.trim(), display: false }, { triggerTurn: true });
          return;
        }
      }
      return; // 留在规划模式。
    } else if (kind !== "dispatch") {
      return; // 留在规划模式，或选择框被取消。
    }
  }

  // 包装 workflow 工具的 `name` 入口：经同一注册表解析所选脚本
  // （saved 优先于内置），计划可分发为内置 plan / deep-research
  // 或任意 saved 工作流，并携带所需执行上下文（如 web 工具）。
  const { name: scriptName, args: explicitArgs } = parseScriptLine(plan.script);
  const storage = deps.getStorage();
  const resolved = storage
    ? resolveWorkflowInvocation(scriptName, explicitArgs, { storage, cwd: deps.getCwd() })
    : undefined;
  if (!resolved) {
    ctx.ui.notify(
      `分发脚本未找到：${scriptName}（非内置 plan/deep-research 且不在 saved/ 中）。留在规划模式，请修正 Script: 行或先创建脚本。`,
      "error",
    );
    return;
  }

  try {
    const sharedContext = [
      session.task,
      plan.design ? `Design document (Design: section, shared by all sub-agents):\n${plan.design}` : "",
      plan.agentsNote ? `Agents (Agents: section, shared by all sub-agents):\n${plan.agentsNote}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const { runId } = deps.getManager().startInBackground(
      resolved.script,
      buildDispatchArgs(scriptName, explicitArgs, plan.tasks, sharedContext),
      { tools: resolved.tools, toolset: resolved.toolset },
    );
    session.activeRunId = runId;
    session.round += 1;
    persistSession();
    ctx.ui.notify(
      `第 ${session.round} 轮分发已启动（${runId}）——${plan.tasks.length} 个任务并行执行。结果回传后我会继续规划，全部完成后输出 [PLAN COMPLETE] 结束，或 /plan off 手动退出。`,
      "info",
    );
    // 保持在规划模式：回传的结果驱动下一轮。
  } catch (error) {
    ctx.ui.notify(`分发启动失败：${error instanceof Error ? error.message : error}`, "error");
  }
}

/** 一轮中的最后一条非 assistant 消息（用户文本或回传的自定义消息）。 */
function lastUserMessage(messages: unknown[]): { customType?: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; customType?: string };
    if (m?.role === "assistant") continue;
    return m;
  }
  return undefined;
}
