/** forceLiveFrom 解析：未结算 HITL / H1 / 互斥 / callId。 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMaxIndexByRunId,
  collectKnownRunIds,
  countForceLiveKeys,
  parseCallId,
  resolveForceLiveFrom,
} from "../src/workflow/force-live.js";
import { journalReplayAllowed, type ResumeReplayState } from "../src/workflow/resume-policy.js";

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
    checkpointSites: new Map(),
    hasUnsettledCheckpoint: false,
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
    /no journal entries/,
  );
});

test("未结算 HITL 拒绝一切 forceLive", () => {
  const top = "top-run";
  const journal = [{ index: 0, runId: top }];
  assert.throws(
    () =>
      resolveForceLiveFrom(
        { callIndex: 0 },
        {
          topRunId: top,
          knownRunIds: collectKnownRunIds(top, journal),
          maxIndexByRunId: buildMaxIndexByRunId(top, journal),
          checkpointSites: new Map(),
          hasUnsettledCheckpoint: true,
        },
      ),
    /waiting or resuming/,
  );
});

test("checkpointId 历史锚点解析", () => {
  const top = "top-run";
  const journal = [
    { index: 0, runId: top },
    { index: 1, runId: top },
  ];
  const sites = new Map([["gate-a", { runId: top, callIndex: 1 }]]);
  const got = resolveForceLiveFrom(
    { checkpointId: "gate-a" },
    {
      topRunId: top,
      knownRunIds: collectKnownRunIds(top, journal),
      maxIndexByRunId: buildMaxIndexByRunId(top, journal),
      checkpointSites: sites,
      hasUnsettledCheckpoint: false,
    },
  );
  assert.equal(got.forceLiveFromIndex, 1);
  assert.equal(got.source, "checkpointId");
  assert.throws(
    () =>
      resolveForceLiveFrom(
        { checkpointId: "missing" },
        {
          topRunId: top,
          knownRunIds: collectKnownRunIds(top, journal),
          maxIndexByRunId: buildMaxIndexByRunId(top, journal),
          checkpointSites: sites,
          hasUnsettledCheckpoint: false,
        },
      ),
    /not found/,
  );
});

test("journalReplayAllowed：frameRunId 门闩 + 下界", () => {
  const state: ResumeReplayState = {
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
