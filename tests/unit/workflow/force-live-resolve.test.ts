/** forceLiveFrom 解析：互斥校验与 callId 锚点。 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMaxIndexByRunId,
  collectKnownRunIds,
  countForceLiveKeys,
  parseCallId,
  resolveForceLiveFrom,
} from "../../../src/workflow/dispatch/force-live.js";
import { journalReplayAllowed, type ReplayState } from "../../../src/workflow/dispatch/replay-policy.js";

test("parseCallId 按最后一个冒号分割", () => {
  assert.deepEqual(parseCallId("run-1:2"), { runId: "run-1", callIndex: 2 });
  assert.deepEqual(parseCallId("run-1-nested1:0"), { runId: "run-1-nested1", callIndex: 0 });
  assert.equal(parseCallId("nope"), undefined);
  assert.equal(parseCallId(":0"), undefined);
  assert.equal(parseCallId("run:"), undefined);
});

test("countForceLiveKeys 互斥", () => {
  assert.equal(countForceLiveKeys({}), 0);
  assert.equal(countForceLiveKeys({ callId: "a:0" }), 1);
  assert.equal(countForceLiveKeys({ callId: "a:0", callIndex: 1 }), 2);
});

test("H1：空 journal 拒绝；越界拒绝；合法通过", () => {
  const top = "top-run";
  const journal = [
    { index: 0, runId: top },
    { index: 1, runId: top },
    { index: 2, runId: top },
  ];
  const ctx = {
    topRunId: top,
    knownRunIds: collectKnownRunIds(top, journal),
    maxIndexByRunId: buildMaxIndexByRunId(top, journal),
  };
  assert.deepEqual(resolveForceLiveFrom({ callIndex: 1 }, ctx), {
    forceLiveFromRunId: top,
    forceLiveFromIndex: 1,
    source: "callIndex",
  });
  assert.throws(() => resolveForceLiveFrom({ callIndex: 3 }, ctx), /out of range/);
  assert.throws(
    () =>
      resolveForceLiveFrom(
        { callIndex: 0 },
        { ...ctx, maxIndexByRunId: new Map(), knownRunIds: new Set([top]) },
      ),
    /no recorded calls/,
  );
});

test("journalReplayAllowed：frameRunId 门闩 + 下界", () => {
  const state: ReplayState = {
    firstMiss: Number.POSITIVE_INFINITY,
    firstEdit: Number.POSITIVE_INFINITY,
    gaps: [],
    forceLiveFromIndex: 1,
    forceLiveFromRunId: "parent",
  };
  assert.equal(journalReplayAllowed(state, "prefix", 0, undefined, "parent"), true);
  assert.equal(journalReplayAllowed(state, "prefix", 1, undefined, "parent"), false);
  assert.equal(journalReplayAllowed(state, "prefix", 1, undefined, "child"), true);
});
