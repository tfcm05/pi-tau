/**
 * M6 失败闭环三件套：Studio 滚到失败行；fork 无 confirm fail-closed；
 * /workflows rerun-failed 复用 R 锚点与确认流。
 * 运行：npm run test:unit -- tests/navigator-m6-fail-closed.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import { keyToAction } from "../src/ui/navigator/keys.js";
import { NavigatorState } from "../src/ui/navigator/state.js";
import {
  indexOfFailedTimelineTarget,
  indexOfFirstFailedAgent,
  timelineBodyOffset,
  type TimelineEntry,
} from "../src/ui/navigator/studio.js";
import { registerWorkflowCommands } from "../src/commands/slash/workflows.js";
import { makeCommandRegistryPi } from "./helpers/mock-pi.js";
import { ABORTED_RERUN_NOTIFY } from "../src/ui/navigator/fail-target.js";

function entries(): TimelineEntry[] {
  return [
    { kind: "phase", label: "phase: A" },
    { kind: "agent", label: "done ok · runA:0", callId: "runA:0", agentStatus: "done" },
    {
      kind: "policy.denied",
      label: "DENIED [c1] tool: reason",
      cardId: "c1",
      taskKey: "step-x",
    },
    {
      kind: "agent",
      label: "error fail · runA:2",
      callId: "runA:2",
      agentStatus: "error",
    },
    { kind: "agent", label: "error later · runA:3", callId: "runA:3", agentStatus: "error" },
  ];
}

test("M6-1：indexOfFirstFailedAgent 取第一条 error；callId 优先", () => {
  const tl = entries();
  assert.equal(indexOfFirstFailedAgent(tl), 3);
  assert.equal(indexOfFirstFailedAgent([{ kind: "log", label: "x" }]), -1);
  // preferred callId 指向较晚的失败步
  assert.equal(indexOfFailedTimelineTarget(tl, "runA:3"), 4);
  // 无 preferred → 回退第一条 error
  assert.equal(indexOfFailedTimelineTarget(tl), 3);
  // preferred 不存在 → 回退
  assert.equal(indexOfFailedTimelineTarget(tl, "runA:999"), 3);
});

test("M6-2：timelineBodyOffset 计入 denied 双行", () => {
  const tl = entries();
  // 0 phase=1, 1 agent=1, 2 denied+cardId=2 → offset to idx 3 = 4
  assert.equal(timelineBodyOffset(tl, 3), 4);
  assert.equal(timelineBodyOffset(tl, 0), 0);
});

test("M6-3：enterTimeline 可落到失败行 cursor/scroll", () => {
  const state = new NavigatorState();
  const tl = entries();
  const idx = indexOfFailedTimelineTarget(tl, "runA:2");
  const scroll = timelineBodyOffset(tl, idx);
  state.enterTimeline("runA", { cursor: idx, scroll });
  assert.equal(state.kind, "timeline");
  assert.equal(state.runId, "runA");
  assert.equal(state.cursor, 3);
  assert.equal(state.scroll, 4);
});

test("M6-4：f 仍映射 forkJournal；与 R 并存", () => {
  assert.deepEqual(keyToAction("f", "runs", "run"), { type: "forkJournal" });
  assert.deepEqual(keyToAction("f", "timeline", "run"), { type: "forkJournal" });
  assert.deepEqual(keyToAction("R", "runs", "run"), { type: "rerunFromFailed" });
});

test("M6-5：/workflows rerun-failed 无 confirm → 不 resume（fail-closed）", async () => {
  let resumed = 0;
  const manager = {
    listRuns: () => [
      {
        runId: "run-fail",
        status: "failed",
        error: "boom",
        errorCode: "AGENT_EXECUTION_ERROR",
        agents: [
          { id: 1, status: "error", callId: "run-fail:1", label: "step", error: "boom" },
        ],
        tokenUsage: { cost: 0.5 },
      },
    ],
    getRun: () => undefined,
    resume: async () => {
      resumed++;
      return true;
    },
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const notifies: string[] = [];
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  await handler("rerun-failed run-fail", {
    ui: { notify: (m: string) => notifies.push(m), setStatus: () => {} },
    mode: "rpc",
    hasUI: true,
  } as never);
  assert.equal(resumed, 0);
  assert.ok(notifies.some((n) => /无法确认重跑|确认框/.test(n)));
});

test("M6-6：/workflows rerun-failed aborted → 短路文案，不 resume", async () => {
  let resumed = 0;
  const manager = {
    listRuns: () => [{ runId: "run-ab", status: "aborted", agents: [] }],
    getRun: () => undefined,
    resume: async () => {
      resumed++;
      return true;
    },
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const notifies: string[] = [];
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  await handler("rerun-failed run-ab", {
    ui: {
      notify: (m: string) => notifies.push(m),
      setStatus: () => {},
      confirm: async () => true,
    },
    mode: "rpc",
    hasUI: true,
  } as never);
  assert.equal(resumed, 0);
  assert.ok(notifies.some((n) => n.includes(ABORTED_RERUN_NOTIFY) || /已中止/.test(n)));
});

test("M6-7：/workflows rerun-failed + confirm 同意 → resume(forceLiveFrom)", async () => {
  const calls: unknown[] = [];
  const manager = {
    listRuns: () => [
      {
        runId: "run-fail",
        status: "failed",
        agents: [
          { id: 1, status: "error", callId: "run-fail:2", label: "step", error: "x" },
        ],
      },
    ],
    getRun: () => undefined,
    resume: async (_id: string, opts: unknown) => {
      calls.push(opts);
      return true;
    },
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  await handler("rerun-failed run-fail", {
    ui: {
      notify: () => {},
      setStatus: () => {},
      confirm: async () => true,
    },
    mode: "rpc",
    hasUI: true,
  } as never);
  assert.equal(calls.length, 1);
  const opts = calls[0] as { forceLiveFrom: { callId: string } };
  assert.equal(opts.forceLiveFrom.callId, "run-fail:2");
});
