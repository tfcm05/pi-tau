import assert from "node:assert/strict";
import test from "node:test";
import { historyCut, isInvalidated, type Invalidation } from "../../../src/workflow/infra/persistence/invalidation.js";

const entry = (index: number, executionSeq: number, runId = "r") => ({ index, executionSeq, runId });
const from = (fromIndex: number, byExecutionSeq: number): Invalidation => ({
  cut: { kind: "suffix", fromIndex }, byExecutionSeq, reason: "rerun",
});

test("invalidation covers earlier physical commits only, not a replayed or newer generation", () => {
  const decisions = [from(2, 1), from(1, 2)];
  assert.equal(isInvalidated(entry(0, 0), "r", decisions), false);
  assert.equal(isInvalidated(entry(2, 1), "r", decisions), true);
  assert.equal(isInvalidated(entry(1, 0), "r", decisions), true);
  assert.equal(isInvalidated(entry(1, 2), "r", decisions), false);
  assert.equal(isInvalidated(entry(2, 3), "r", decisions), false);
  assert.equal(isInvalidated(entry(2, 0), "r", []), false);
});

test("a root cut covers nested frames and an unproven window widens the cut", () => {
  const facts = [{ frameId: "r", callIndex: 0, kind: "accepted", hash: "x", replayUnit: "serial", executionSeq: 0 }] as const;
  assert.deepEqual(historyCut("r", facts, "r", 1), { kind: "suffix", fromIndex: 1 });
  assert.deepEqual(historyCut("r", facts, "r-nested1", 1), { kind: "root" });
  assert.deepEqual(historyCut("r", [{ ...facts[0], replayUnit: "root" }], "r", 1), { kind: "root" });
  const decision = { byExecutionSeq: 1, reason: "rerun", cut: { kind: "root" } } as const;
  assert.equal(isInvalidated(entry(0, 0, "r-nested1"), "r", [decision]), true);
  assert.equal(isInvalidated(entry(0, 1, "r-nested1"), "r", [decision]), false);
});
