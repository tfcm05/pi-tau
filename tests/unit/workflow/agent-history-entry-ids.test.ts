/** 使用真实 Pi 的公开投影测试历史分叉点，只有持久化消息有原生条目 ID。 */
import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { compactProjectedAgentHistory } from "../../../src/workflow/agents/agent/history.js";

type Appendable = Parameters<SessionManager["appendMessage"]>[0];
type AssistantPart = Extract<Appendable, { role: "assistant" }>["content"][number];

/** 助手消息的必填项（provider/usage 等）不影响 id 解析，只求类型成立。 */
function assistantMessage(content: AssistantPart[], timestamp = 2): Appendable {
  return {
    role: "assistant" as const,
    content,
    timestamp,
    api: "anthropic-messages" as const,
    provider: "test",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "endTurn",
    // provider/usage/stopReason 的形状与本用例无关，只求通过 appendMessage 的类型门槛。
  } as unknown as Appendable;
}

test("投影驱动的历史逐条带上 entryId", () => {
  const manager = SessionManager.inMemory("/tmp");
  const userId = manager.appendMessage({ role: "user", content: [{ type: "text", text: "第一步" }], timestamp: 1 });
  const assistantId = manager.appendMessage(assistantMessage([{ type: "text", text: "做完了" }]));

  const history = compactProjectedAgentHistory([], manager.buildSessionProjection());

  assert.equal(history.length, 2);
  assert.equal(history[0]?.text, "第一步");
  assert.equal(history[0]?.entryId, userId);
  assert.equal(history[1]?.entryId, assistantId);
});

test("一条消息拆成多个展示条目时共用同一个 entryId", () => {
  const manager = SessionManager.inMemory("/tmp");
  const id = manager.appendMessage(
    assistantMessage([
      { type: "text", text: "先看看文件" },
      { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
    ]),
  );

  const history = compactProjectedAgentHistory([], manager.buildSessionProjection());

  assert.equal(history.length, 2, "文本 + 工具调用拆成两条");
  assert.deepEqual(
    history.map((entry) => entry.entryId),
    [id, id],
  );
});

test("未落盘的实时尾部没有 entryId（调用方据此退回会话末分叉）", () => {
  const manager = SessionManager.inMemory("/tmp");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "已落盘" }], timestamp: 1 });
  const projected = manager.buildSessionProjection();
  const tail = assistantMessage([{ type: "text", text: "还在流式输出" }], 3);

  const history = compactProjectedAgentHistory([...projected.messages, tail], projected);

  assert.equal(history.length, 2);
  assert.ok(history[0]?.entryId, "已落盘的有 id");
  assert.equal(history[1]?.entryId, undefined, "尾部没有 id");
});

test("同样的文本不能误指到其他分支，未持久化的副本不能冒充条目", () => {
  const manager = SessionManager.inMemory("/tmp");
  const root = manager.appendMessage({ role: "user", content: [{ type: "text", text: "根" }], timestamp: 1 });
  const sibling = manager.appendMessage(assistantMessage([{ type: "text", text: "相同" }]));
  manager.branch(root);
  const current = manager.appendMessage(assistantMessage([{ type: "text", text: "相同" }]));
  const projection = manager.buildSessionProjection();
  const clone = { ...projection.messages.at(-1)! };
  const history = compactProjectedAgentHistory([clone], projection);
  assert.deepEqual(history.map(({ entryId }) => entryId), [root, current, undefined]);
  assert.notEqual(sibling, current);
});
