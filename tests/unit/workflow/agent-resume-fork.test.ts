import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTINUATION_NOTE,
  resolveAttemptContinuation,
  withContinuationNote,
} from "../../../src/workflow/dispatch/agent-call/continuation.js";

test("promptOverride wins over everything and never gets a continuation note", () => {
  const decision = resolveAttemptContinuation({
    promptOverride: { sessionFile: "/tmp/override.jsonl", branchEntryId: "e1" },
    priorSession: { sessionFile: "/tmp/prior.jsonl" },
    continueAfterInterruption: true,
  });
  assert.equal(decision.reason, "override");
  assert.deepEqual(decision.fork, { sessionFile: "/tmp/override.jsonl", branchEntryId: "e1" });
});

test("an interrupted attempt continues the recorded sub-session", () => {
  const decision = resolveAttemptContinuation({
    priorSession: { sessionId: "s1", sessionFile: "/tmp/prior.jsonl" },
    continueAfterInterruption: true,
  });
  assert.equal(decision.reason, "continue");
  assert.deepEqual(decision.fork, { sessionFile: "/tmp/prior.jsonl" });
});

test("a plain error retry starts fresh even when a prior session exists", () => {
  // 错误重试不继承上下文：半成品不该被当成既有进度。
  const decision = resolveAttemptContinuation({
    priorSession: { sessionFile: "/tmp/prior.jsonl" },
    continueAfterInterruption: false,
  });
  assert.equal(decision.reason, "fresh");
  assert.equal(decision.fork, undefined);
});

test("interruption without a persisted session falls back to a fresh session", () => {
  const decision = resolveAttemptContinuation({ priorSession: { sessionId: "s1" }, continueAfterInterruption: true });
  assert.equal(decision.reason, "fresh");
  assert.equal(decision.fork, undefined);

  const empty = resolveAttemptContinuation({ priorSession: { sessionFile: "" }, continueAfterInterruption: true });
  assert.equal(empty.reason, "fresh");
});

test("withContinuationNote appends the note and keeps the original prompt intact", () => {
  const prompt = "Task-2：把 readRootExtra 接进 deriveRules";
  const combined = withContinuationNote(prompt);
  assert.ok(combined.startsWith(prompt));
  assert.ok(combined.endsWith(CONTINUATION_NOTE));
  assert.equal(withContinuationNote(combined), `${combined}\n\n${CONTINUATION_NOTE}`);
});
