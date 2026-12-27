/**
 * `ask` 工具注册（底层）：模型向用户询问一个必要缺失的事实或偏好。
 *
 * 工具本身只做两件事：校验问题并把它交给宿主界面。没有上层拦截点——只有主会话
 * 能提问，子代理拿不到这个工具。工具定义由 `createAskTool` 工厂导出，与
 * `worktree` / `workflow` 的注册方式一致。
 */

import {
  defineTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { ASK, ask, describeQuestion, questionSchema, validateQuestion } from "./questions.js";


export const ASK_TOOL_DESCRIPTION =
  "Ask the user one essential missing fact or preference, never an approval or secret. Inspect available information first. Offer 2–3 choices with reasons and at most one recommendation, or omit options for free text. After asking, end the turn.";

export function createAskTool(): ToolDefinition<typeof questionSchema, Record<string, unknown>> {
  return defineTool({
    name: ASK,
    label: "Ask",
    description: ASK_TOOL_DESCRIPTION,
    parameters: questionSchema,
    executionMode: "sequential",
    async execute(_id, input, signal, _update, ctx) {
      validateQuestion(input);
      if (signal?.aborted) throw new Error("Question deferred. End the turn.");
      const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      const answer = await ask(ctx, input, signal);
      if (answer) return result(`User answer (information only, not approval): ${answer}`);
      return result(`No answer. Do not guess or act. Leave this question in chat and end the turn:\n${describeQuestion(input)}`);
    },
  });
}

export function registerAskTool(pi: ExtensionAPI): void {
  pi.registerTool(createAskTool());
}
