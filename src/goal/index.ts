/**
 * Goal（独立模式）：一条目标陈述 + 可选的计划文档 + 受限的自动推进。
 *
 * 语义：
 * - 目标与状态以带版本快照追加在 Pi 会话的当前分支，随 /resume、/tree、/fork、
 *   /compact 恢复；恢复后的 active 会先呈现为 paused，等用户 /goal resume。
 * - 计划文档是磁盘上的普通 Markdown（`.pi/goals/<goalId>/plan.md`），写不写由模型
 *   按任务难易度决定，人和模型都能随时改。
 * - 是否继续推进由 Pi 的 agent_before_settle 边界决定：active 时追加一条隐藏的
 *   Goal 续跑消息再请求一个回合；用户中断、错误、无进展或连续自动回合到上限会暂停。
 * - 权限由 `permission/rules` 的规则组决定；是否调用 workflow 由模型自己决定。
 */

import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { appendSlashOutput } from "../slash-output.js";
import {
  GOAL_MAX_AUTO_TURNS,
  GOAL_MESSAGE_TYPE,
  GOAL_ENTRY_TYPE,
  buildGoalReminder,
  createGoalSnapshot,
  describeGoal,
  isSafeGoalId,
  nextSnapshot,
  readPlan,
  restoreGoalFromBranch,
  validateObjective,
  writePlan,
  type BranchEntry,
  type GoalSnapshot,
  type GoalStatus,
} from "./state.js";
import { createGoalTool } from "./tool.js";
export { createGoalTool, type GoalToolOptions } from "./tool.js";

type Host = Pick<ExtensionContext, "ui" | "sessionManager"> & Partial<Pick<ExtensionContext, "mode" | "hasUI" | "isIdle" | "hasPendingMessages">>;
type StatusHost = Partial<Pick<ExtensionContext, "ui">>;

function notify(ctx: StatusHost | undefined, message: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    ctx?.ui?.notify?.(message, level);
  } catch {
    // 通知失败不影响 Goal 状态。
  }
}

function updateFooter(ctx: StatusHost | undefined, goal: GoalSnapshot | null): void {
  const text = !goal
    ? undefined
    : goal.status === "active"
      ? `goal: active (turn ${goal.turns})`
      : goal.reason
        ? `goal: ${goal.status} (${goal.reason})`
        : `goal: ${goal.status}`;
  try {
    ctx?.ui?.setStatus?.("goal", text);
  } catch {
    // 宿主没有 footer 状态区时忽略。
  }
}

export function registerGoal(pi: ExtensionAPI, deps: { getCwd(): string }) {
  let goal: GoalSnapshot | null = null;
  let progressThisTurn = false;
  let autoTurn = false;
  let inRun = false;
  let reminderArmed = false;
  const getCwd = () => deps.getCwd();

  function appendSnapshot(next: GoalSnapshot | null): void {
    try {
      pi.appendEntry(GOAL_ENTRY_TYPE, next);
    } catch (err) {
      // 会话存储短暂不可用不能静默停止续跑；内存状态继续推进并在下次可写时落盘。
      console.warn("[goal] 追加 Goal 状态失败：", err);
    }
  }

  function persist(next: GoalSnapshot | null, ctx?: StatusHost): void {
    goal = next;
    appendSnapshot(next);
    updateFooter(ctx, next);
  }

  function withStatus(status: GoalStatus, reason: string | undefined, ctx: StatusHost): void {
    if (!goal) return;
    const next = nextSnapshot(goal, { status, reason });
    persist(next, ctx);
  }

  /** 从当前分支恢复状态；active 恢复成 paused，必须由用户显式 resume 才继续花钱跑模型。 */
  function restore(ctx: Host): void {
    inRun = false;
    reminderArmed = false;
    progressThisTurn = false;
    autoTurn = false;
    const branch = ctx.sessionManager.getBranch() as BranchEntry[];
    const restored = restoreGoalFromBranch(branch);
    goal =
      restored && restored.status === "active"
        ? { ...restored, status: "paused", reason: "会话恢复，使用 /goal resume 继续" }
        : restored;
    updateFooter(ctx, goal);
  }

  async function awaitRunIfHeadless(ctx: ExtensionCommandContext): Promise<void> {
    if (ctx.mode !== "print" && ctx.mode !== "json") return;
    if (typeof ctx.waitForIdle !== "function") return;
    const deadline = Date.now() + 10_000;
    while (typeof ctx.isIdle === "function" && ctx.isIdle() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await ctx.waitForIdle();
  }

  function beginTurn(next: GoalSnapshot): void {
    autoTurn = false;
    progressThisTurn = false;
    pi.sendMessage(
      { customType: GOAL_MESSAGE_TYPE, content: buildGoalReminder(next, getCwd()), display: false },
      { triggerTurn: true },
    );
  }

  async function startGoal(objective: string, ctx: ExtensionCommandContext): Promise<void> {
    const next = createGoalSnapshot(objective);
    persist(next, ctx);
    beginTurn(next);
    await awaitRunIfHeadless(ctx);
  }

  function pauseGoal(reason: string, ctx: StatusHost): void {
    if (!goal || goal.status !== "active") return;
    withStatus("paused", reason, ctx);
  }

  async function resumeGoal(ctx: ExtensionCommandContext): Promise<void> {
    if (!goal) {
      notify(ctx, "没有活动目标。用 /goal <目标> 开始。", "warning");
      return;
    }
    if (goal.status === "complete") {
      notify(ctx, "Goal 已完成；用 /goal stop 清除，或用 /goal <新目标> 开始新目标。", "warning");
      return;
    }
    if (goal.status === "active" && typeof ctx.isIdle === "function" && !ctx.isIdle()) {
      notify(ctx, "Goal 正在运行；用 /goal pause 暂停。", "info");
      return;
    }
    const next = nextSnapshot(goal, { status: "active", reason: undefined, autoTurns: 0 });
    persist(next, ctx);
    beginTurn(next);
    await awaitRunIfHeadless(ctx);
  }

  function stopGoal(ctx: StatusHost): void {
    autoTurn = false;
    progressThisTurn = false;
    reminderArmed = false;
    persist(null, ctx);
    notify(ctx, "已退出 Goal，不再自动推进。", "info");
  }

  async function showGoalPanel(ctx: ExtensionCommandContext): Promise<void> {
    if (!goal) {
      appendSlashOutput(pi, "goal", "没有活动目标。用 /goal <目标> 开始。");
      return;
    }
    const current = goal;
    const summary = describeGoal(current, getCwd());
    if (!ctx.hasUI) {
      appendSlashOutput(pi, "goal", summary);
      return;
    }
    const actions =
      current.status === "active"
        ? ["暂停 Goal", "退出 Goal", "返回"]
        : current.status === "complete"
          ? ["退出 Goal", "返回"]
          : ["继续 Goal", "退出 Goal", "返回"];
    const picked = await ctx.ui.select(summary, actions);
    if (!picked || picked === "返回" || goal !== current) return;
    if (picked === "继续 Goal") {
      await resumeGoal(ctx);
    } else if (picked === "暂停 Goal") {
      pauseGoal("用户暂停", ctx);
      notify(ctx, "Goal 已暂停。用 /goal resume 继续。", "info");
    } else if (picked === "退出 Goal") {
      stopGoal(ctx);
    }
  }

  // --------------------------------------------------------------- 斜杠命令

  pi.registerCommand("goal", {
    description: "目标：/goal <目标> | status | pause | resume | stop",
    async handler(raw, ctx) {
      const text = raw.trim();
      if (!text) {
        await showGoalPanel(ctx);
        return;
      }
      if (text === "status") {
        appendSlashOutput(pi, "goal", goal ? describeGoal(goal, getCwd()) : "没有活动目标。用 /goal <目标> 开始。");
        return;
      }
      if (text === "pause") {
        if (!goal || goal.status !== "active") {
          notify(ctx, "没有进行中的 Goal 可暂停。", "warning");
          return;
        }
        pauseGoal("用户暂停", ctx);
        notify(ctx, "Goal 已暂停。用 /goal resume 继续。", "info");
        return;
      }
      if (text === "resume") {
        await resumeGoal(ctx);
        return;
      }
      if (text === "stop") {
        stopGoal(ctx);
        return;
      }
      if (goal && goal.status !== "complete") {
        notify(ctx, "已有一个 Goal；用 /goal resume 继续，/goal stop 退出后再开始新目标。", "warning");
        return;
      }
      let objective: string;
      try {
        objective = validateObjective(text);
      } catch (err) {
        notify(ctx, err instanceof Error ? err.message : String(err), "error");
        return;
      }
      await startGoal(objective, ctx);
    },
  });

  // ------------------------------------------------------------- 模型侧工具

  pi.registerTool(
    createGoalTool({
      getCwd,
      getGoal: () => goal,
      complete(current, evidence, ctx) {
        persist(nextSnapshot(current, { status: "complete", evidence, reason: undefined }), ctx);
        notify(ctx, `Goal 已完成：${evidence}`, "info");
      },
      blocked(current, reason, ctx) {
        persist(nextSnapshot(current, { status: "blocked", reason, evidence: undefined }), ctx);
        notify(ctx, `Goal 被阻塞：${reason}`, "warning");
      },
    }),
  );

  // ------------------------------------------------------------ 生命周期与续跑

  pi.on("agent_start", () => {
    inRun = true;
    autoTurn = false;
    progressThisTurn = false;
  });

  // 用户主动输入（包括中途 steer/followUp）重置“自动回合”身份，避免把用户回合误判为停滞。
  pi.on("input", (event) => {
    if (event.source === "interactive" || event.source === "rpc") {
      autoTurn = false;
      progressThisTurn = false;
    }
    return undefined;
  });

  // 计划文档写入也算进展；goal 的只读/completion 动作不算“执行工作”。
  pi.on("tool_execution_start", (event) => {
    if (!goal || goal.status !== "active") return;
    if (event.toolName === "goal") {
      const action = event.args && typeof event.args === "object" ? (event.args as { action?: unknown }).action : undefined;
      if (action === "write") progressThisTurn = true;
      return;
    }
    progressThisTurn = true;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const current = goal;
    if (!current) {
      reminderArmed = false;
      return undefined;
    }
    if (current.status !== "active") {
      const shouldRemind = reminderArmed;
      reminderArmed = false;
      if (!shouldRemind || current.status === "complete") return undefined;
      return {
        entries: [
          ...(event.entries ?? []),
          {
            type: "custom_message" as const,
            customType: GOAL_MESSAGE_TYPE,
            content: buildGoalReminder(current, getCwd()),
            display: false,
          },
        ],
      };
    }
    if (event.outcome === "aborted") {
      pauseGoal("用户中断", ctx);
      return undefined;
    }
    if (event.outcome === "error") {
      pauseGoal("执行错误", ctx);
      return undefined;
    }
    // 有排队用户消息时先让它们跑完；下一边界再续跑 Goal。
    if ((event.context?.pendingMessages?.length ?? 0) > 0) return undefined;
    if (autoTurn && !progressThisTurn) {
      pauseGoal("无进展（stalled）", ctx);
      return undefined;
    }
    if (current.autoTurns >= GOAL_MAX_AUTO_TURNS) {
      pauseGoal(`连续自动回合达到上限（${GOAL_MAX_AUTO_TURNS}）`, ctx);
      return undefined;
    }
    const next = nextSnapshot(current, { turns: current.turns + 1, autoTurns: current.autoTurns + 1 });
    goal = next;
    appendSnapshot(next);
    updateFooter(ctx, next);
    autoTurn = true;
    progressThisTurn = false;
    reminderArmed = false;
    return {
      entries: [
        ...(event.entries ?? []),
        {
          type: "custom_message" as const,
          customType: GOAL_MESSAGE_TYPE,
          content: buildGoalReminder(next, getCwd()),
          display: false,
        },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", (event, ctx) => {
    inRun = false;
    // 安全网：active Goal 正常应已在 settle 边界续跑；若仍落到 settle，暂停避免空转。
    if (goal?.status === "active") pauseGoal(event.aborted ? "用户中断" : "运行意外结束", ctx);
  });

  pi.on("session_compact", () => {
    if (!goal || goal.status === "complete") return;
    if (inRun) {
      reminderArmed = true;
      return;
    }
    try {
      pi.sendMessage(
        { customType: GOAL_MESSAGE_TYPE, content: buildGoalReminder(goal, getCwd()), display: false },
        { triggerTurn: false },
      );
    } catch {
      // 会话存储不可用时不阻断压缩完成。
    }
  });

  pi.on("session_shutdown", () => {
    goal = null;
    inRun = false;
    reminderArmed = false;
    progressThisTurn = false;
    autoTurn = false;
  });

  pi.on("session_tree", (_event, ctx) => restore(ctx));

  return restore;
}

/** 供 shell/测试直接导入，避免重复拼写错误。 */
export { isSafeGoalId, GOAL_ENTRY_TYPE, GOAL_MESSAGE_TYPE };
export type { GoalSnapshot, GoalStatus };
export { readPlan, writePlan };
