/**
 * forceLiveFrom 集成测：解析 callId、完成态拒绝、从锚点重跑。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/index.js";
import { hangUntilAborted, journalMap, waitStatus } from "../../helpers/run.js";
import { withTempCwd } from "../../helpers/temp.js";
import { assertAccepted, assertRejected } from "../../helpers/manager-fixtures.js";
import { runWorkflow, type JournalEntry } from "../../../src/workflow/index.js";

const THREE = `
  export const meta = { name: "three-step", description: "t" };
  const a = await agent("one");
  const b = await agent("two");
  const c = await agent("three");
  return { a, b, c };
`;

test("T1：三步全命中；force 第二步 → 1 replay，2–3 live", async () => {
  const runId = "force-t1";
  const journal: JournalEntry[] = [];
  await runWorkflow(THREE, {
    agent: {
      async run(prompt: string) {
        return `cached:${prompt}`;
      },
    },
    persistLogs: false,
    runId,
    onAgentJournal: (e) => journal.push(e),
  });

  const live: string[] = [];
  const result = await runWorkflow<{ a: string; b: string; c: string }>(THREE, {
    agent: {
      async run(prompt: string) {
        live.push(prompt);
        return `live:${prompt}`;
      },
    },
    persistLogs: false,
    runId,
    replayJournal: journalMap(runId, journal),
    forceLiveFromIndex: 1,
    forceLiveFromRunId: runId,
  });
  assert.deepEqual(live, ["two", "three"]);
  assert.equal(result.result.a, "cached:one");
  assert.equal(result.result.b, "live:two");
  assert.equal(result.result.c, "live:three");
});

test("T2：replay-completed + 缺口 + F=2", async () => {
  const runId = "force-t2";
  const script = `
    export const meta = { name: "gap-f", description: "t" };
    const [x, y] = await parallel([() => agent("x"), () => agent("y")]);
    const z = await agent("z");
    return { x, y, z };
  `;
  const journal: JournalEntry[] = [];
  await runWorkflow(script, {
    agent: {
      async run(p: string) {
        return `c:${p}`;
      },
    },
    persistLogs: false,
    runId,
    onAgentJournal: (e) => journal.push(e),
  });
  const partial = journal.filter((e) => e.index !== 0);
  const live: string[] = [];
  await runWorkflow(script, {
    agent: {
      async run(p: string) {
        live.push(p);
        return `live:${p}`;
      },
    },
    persistLogs: false,
    runId,
    replayJournal: journalMap(runId, partial),
    replayPolicy: "replay-completed",
    forceLiveFromIndex: 2,
    forceLiveFromRunId: runId,
  });
  assert.ok(live.includes("x"));
  assert.ok(live.includes("z"));
});

test("T3：自然 edit 早于 F → 更早 live", async () => {
  const runId = "force-t3";
  const journal: JournalEntry[] = [];
  await runWorkflow(THREE, {
    agent: {
      async run(p: string) {
        return `c:${p}`;
      },
    },
    persistLogs: false,
    runId,
    onAgentJournal: (e) => journal.push(e),
  });
  const edited = `
    export const meta = { name: "three-step", description: "t" };
    const a = await agent("ONE-EDITED");
    const b = await agent("two");
    const c = await agent("three");
    return { a, b, c };
  `;
  const live: string[] = [];
  await runWorkflow(edited, {
    agent: {
      async run(p: string) {
        live.push(p);
        return `live:${p}`;
      },
    },
    persistLogs: false,
    runId,
    replayJournal: journalMap(runId, journal),
    forceLiveFromIndex: 2,
    forceLiveFromRunId: runId,
  });
  assert.ok(live.includes("ONE-EDITED"));
});

test(
  "T5/H1：越界 callIndex 拒绝；状态不变",
  withTempCwd(async (cwd) => {
    let n = 0;
    const agent = {
      async run(prompt: string, options?: { signal?: AbortSignal }) {
        if (prompt === "two" && n++ === 0) return hangUntilAborted(options);
        return `ok:${prompt}`;
      },
    };
    const manager = new WorkflowManager({ cwd, agent, concurrency: 1 });
    const { runId, promise } = manager.startInBackground(THREE);
    promise.catch(() => {});
    for (let i = 0; i < 200 && n === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
    await waitStatus(manager, runId, "detached");
    assert.deepEqual(await manager.rerun(runId, { forceLiveFrom: { callIndex: 99 } }), { kind: "rejected", reason: "INVALID_TARGET" });
    assert.equal(manager.getPersistence().load(runId)?.status, "detached");
  }),
);

test(
  "an unapproved rerun leaves the committed cut unchanged",
  withTempCwd(async (cwd) => {
    let n = 0;
    const agent = {
      async run(prompt: string, options?: { signal?: AbortSignal }) {
        if (prompt === "two" && n++ === 0) return hangUntilAborted(options);
        return "ok";
      },
    };
    const manager = new WorkflowManager({ cwd, agent, concurrency: 1 });
    const { runId, promise } = manager.startInBackground(THREE);
    promise.catch(() => {});
    for (let i = 0; i < 200 && n === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
    await waitStatus(manager, runId, "detached");
    const outcome = await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } });
    assert.equal(outcome.kind, "confirmation-required");
    assert.deepEqual(outcome.confirmation.target, { kind: "root" });
    assert.equal(manager.getPersistence().loadCommitted(runId)?.invalidations, undefined);
  }),
);

test(
  "T15：completed + 纯 resume 仍失败；显式重跑意图（forceLiveFrom）允许",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(p: string) {
          return p;
        },
      },
    });
    const result = await manager.runSync(THREE);
    const runId = result.runId;
    assert.ok(runId, "runSync returns runId");
    assert.equal(manager.getPersistence().load(runId!)?.status, "completed");
    // 普通 reattach 不重跑已完成的运行：这是状态拒绝，不是布尔 false。
    assertRejected(await manager.reattachRun(runId!), "INVALID_STATE");
    // 改定义属于 rerun：同一个入口带着不同脚本时是拒绝，而不是隐式升级。
    const edited = THREE.replace('agent("one")', 'agent("one-edited")');
    assert.notEqual(edited, THREE);
    assertRejected(await manager.reattachRun(runId!, { expectedDefinition: { script: edited } }), "DEFINITION_CHANGED");
    // 显式「从某步重跑」是允许的（时间轴改一步再跑就是这条路）。
    const requested = await manager.rerun(runId!, { forceLiveFrom: { callIndex: 0 } });
    assert.equal(requested.kind, "confirmation-required");
    assertAccepted(await manager.rerun(runId!, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "确认后应接纳重跑", { action: "rerun", runId: runId!, state: "running" });
  }),
);

test(
  "manager resume forceLiveFrom callId：后缀 live",
  withTempCwd(async (cwd) => {
    let n = 0;
    const live: string[] = [];
    const agent = {
      async run(prompt: string, options?: { signal?: AbortSignal }) {
        if (prompt === "two" && n++ === 0) return hangUntilAborted(options);
        live.push(prompt);
        return `ok:${prompt}`;
      },
    };
    const manager = new WorkflowManager({ cwd, agent, concurrency: 1 });
    const { runId, promise } = manager.startInBackground(THREE);
    promise.catch(() => {});
    for (let i = 0; i < 200 && n === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
    await waitStatus(manager, runId, "detached");
    live.length = 0;
    // The interrupted call is a valid target even though it has no success checkpoint.
    const callId = `${runId}:1`;
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callId } }, async () => true),
      "确认后应接纳重跑", { action: "rerun", runId, state: "running" });
    await waitStatus(manager, runId, "completed");
    assert.deepEqual(live, ["two", "three"]);
  }),
);

test("父 forceLive ⇒ 子帧无 journal 重放", async () => {
  const parentId = "force-child-no-replay";
  const childScript = `
    export const meta = { name: "child", description: "c" };
    return await agent("child-step");
  `;
  const parentScript = `
    export const meta = { name: "parent", description: "p" };
    const p0 = await agent("parent-0");
    const child = await workflow(${JSON.stringify(childScript)});
    const p1 = await agent("parent-1");
    return { p0, child, p1 };
  `;
  const journal: JournalEntry[] = [];
  await runWorkflow(parentScript, {
    agent: {
      async run(p: string) {
        return `c:${p}`;
      },
    },
    persistLogs: false,
    runId: parentId,
    onAgentJournal: (e) => journal.push(e),
  });
  const live: string[] = [];
  await runWorkflow(parentScript, {
    agent: {
      async run(p: string) {
        live.push(p);
        return `live:${p}`;
      },
    },
    persistLogs: false,
    runId: parentId,
    replayJournal: journalMap(parentId, journal),
    forceLiveFromIndex: 0,
    forceLiveFromRunId: parentId,
  });
  assert.ok(live.includes("child-step"), "child must re-run live when parent is forceLive target");
  assert.ok(live.includes("parent-0"));
  assert.ok(live.includes("parent-1"));
});

test("T9：hostGate 在 forceLive 路径会再跑（replay 不跑）— smoke via live count", async () => {
  // hostGate integration covered by host-gate tests; here ensure force path is live
  const runId = "force-t9";
  const journal: JournalEntry[] = [];
  await runWorkflow(THREE, {
    agent: {
      async run(p: string) {
        return p;
      },
    },
    persistLogs: false,
    runId,
    onAgentJournal: (e) => journal.push(e),
  });
  let lives = 0;
  await runWorkflow(THREE, {
    agent: {
      async run() {
        lives++;
        return "x";
      },
    },
    persistLogs: false,
    runId,
    replayJournal: journalMap(runId, journal),
    forceLiveFromIndex: 2,
    forceLiveFromRunId: runId,
  });
  assert.equal(lives, 1);
});

test("T13：工具层 forceLive 无 reattachFromRunId 拒绝（见 workflow-tool.test.ts）", () => {
  assert.ok(true);
});
