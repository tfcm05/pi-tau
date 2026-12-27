/**
 * `goal` 工具（模型面）：读写当前 Goal 的计划文档，或带证据完成 / 带原因报告阻塞。
 *
 * 工具定义只负责参数校验与结果包装；Goal 状态、快照持久化、通知与续跑仍在
 * `goal/index.ts`。与 `worktree` / `workflow` 一样由模块导出工厂，再由模块自己的
 * 注册函数调用 `pi.registerTool`。
 */

import {
  defineTool,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describeGoal, writePlan, type GoalSnapshot } from "./state.js";

const goalToolSchema = Type.Object({
  action: Type.Union([
    Type.Literal("read"),
    Type.Literal("write"),
    Type.Literal("complete"),
    Type.Literal("blocked"),
  ]),
  plan: Type.Optional(Type.String({ description: "Full Markdown to write the plan document (action=write)." })),
  evidence: Type.Optional(
    Type.String({ description: "What was verified before declaring the Goal complete (action=complete)." }),
  ),
  reason: Type.Optional(Type.String({ description: "Concrete blocking condition (action=blocked)." })),
});

export interface GoalToolOptions {
  getCwd: () => string;
  getGoal: () => GoalSnapshot | null;
  /** 写入 complete 快照并通知用户；调用前工具已确认 Goal 仍为 active。 */
  complete: (current: GoalSnapshot, evidence: string, ctx: ExtensionContext) => void;
  /** 写入 blocked 快照并通知用户；调用前工具已确认 Goal 仍为 active。 */
  blocked: (current: GoalSnapshot, reason: string, ctx: ExtensionContext) => void;
}

export function createGoalTool(options: GoalToolOptions): ToolDefinition<typeof goalToolSchema, Record<string, unknown>> {
  return defineTool({
    name: "goal",
    label: "Goal",
    description:
      "Read or update the Goal plan document, or report the active Goal complete/blocked with evidence/reason. The plan is optional; only use when a Goal is active. This tool never grants permission.",
    parameters: goalToolSchema,
    async execute(_id, input, _signal, _update, ctx) {
      const current = options.getGoal();
      if (!current) throw new Error("No active Goal.");
      const accept = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      if (input.action === "read") {
        return accept(describeGoal(current, options.getCwd()));
      }
      if (input.action === "write") {
        if (current.status !== "active") throw new Error(`Goal is not active (${current.status}).`);
        if (typeof input.plan !== "string" || !input.plan.trim()) throw new Error("plan 不能为空。");
        const path = writePlan(options.getCwd(), current.goalId, input.plan);
        return accept(`已写入 ${path}`);
      }
      if (input.action === "complete") {
        if (current.status !== "active") throw new Error(`Goal is not active (${current.status}).`);
        const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
        if (!evidence) throw new Error("complete 需要 evidence：请写明已验证什么。");
        options.complete(current, evidence, ctx);
        return accept(`Goal 已标记 complete。\n证据：${evidence}`);
      }
      if (input.action === "blocked") {
        if (current.status !== "active") throw new Error(`Goal is not active (${current.status}).`);
        const reason = typeof input.reason === "string" ? input.reason.trim() : "";
        if (!reason) throw new Error("blocked 需要 reason：请写明具体阻塞。");
        options.blocked(current, reason, ctx);
        return accept(`Goal 已标记 blocked。\n原因：${reason}`);
      }
      throw new Error(`未知 action：${String(input.action)}`);
    },
  });
}
