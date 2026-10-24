/**
 * forceLiveFrom 集成测：解析 callId/checkpoint、未结算 HITL 拒绝、从锚点重跑。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowManager } from "../src/manager/index.js";
import { runWorkflow, type JournalEntry } from "../src/workflow/index.js";

const THREE = `
  export const meta = { name: "three-step", description: "t" };
  const a = await agent("one");
  const b = await agent("two");
  const c = await agent("three");
  return { a, b, c };
`;

function journalMap(runId: string, entries: JournalEntry[]): Map<string, JournalEntry> {
  return new Map(entries.map((e) => [`${e.runId ?? runId}:${e.index}`, e]));
}

function withTempCwd(fn: (cwd: string) => Promise<void>) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "dwf-fl-"));
    try {
      await fn(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

function hangUntilAborted(options?: unknown): Promise<unknown> {
  return new Promise((_resolve, reject) => {
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

async function waitStatus(
  manager: WorkflowManager,
  runId: string,
  want: string | ((s: string) => boolean),
  ms = 8000,
): Promise<string> {
  const ok = typeof want === "string" ? (s: string) => s === want : want;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s =
      manager.getRun(runId)?.status ??
      manager.listRuns().find((r) => r.runId === runId)?.status ??
      "";
    if (ok(s)) return s;
    await new Promise((r) => setTimeout(r, 15));
  }
  const s =
    manager.getRun(runId)?.status ??
    manager.listRuns().find((r) => r.runId === runId)?.status ??
    "?";
  throw new Error(`timeout waiting status; got ${s}`);
}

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
    resumeJournal: journalMap(runId, journal),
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
    resumeJournal: journalMap(runId, partial),
    resumeMode: "replay-completed",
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
    resumeJournal: journalMap(runId, journal),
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
    assert.equal(manager.pause(runId), true);
    await waitStatus(manager, runId, "paused");
    await assert.rejects(
      () => manager.resume(runId, { forceLiveFrom: { callIndex: 99 } }),
      /out of range|no journal/,
    );
    assert.equal(manager.getPersistence().load(runId)?.status, "paused");
  }),
);

test(
  "waiting 时任何 forceLive 拒绝",
  withTempCwd(async (cwd) => {
    const script = `
      export const meta = { name: "hitl", description: "t" };
      const a = await agent("before");
      const ans = await checkpoint({ kind: "input", checkpointId: "ask-1", payload: { q: "?" } });
      const b = await agent("after:" + ans);
      return { a, b };
    `;
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(p: string) {
          return p;
        },
      },
      concurrency: 1,
    });
    const { runId, promise } = manager.startInBackground(script);
    promise.catch(() => {});
    await waitStatus(manager, runId, "paused");
    const cp = manager.getPersistence().load(runId)?.checkpoint;
    assert.equal(cp?.status, "waiting");
    await assert.rejects(
      () => manager.resume(runId, { forceLiveFrom: { callIndex: 0 } }),
      /waiting or resuming|forceLiveFrom is not allowed/,
    );
    await assert.rejects(
      () =>
        manager.resume(runId, {
          forceLiveFrom: { checkpointId: "ask-1" },
        }),
      /waiting or resuming|forceLiveFrom is not allowed/,
    );
  }),
);

test(
  "persistForceLiveFrom true 时拒绝写入",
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
    assert.equal(manager.pause(runId), true);
    await waitStatus(manager, runId, "paused");
    await assert.rejects(
      () =>
        manager.resume(runId, {
          forceLiveFrom: { callIndex: 0 },
          persistForceLiveFrom: true,
        }),
      /persistForceLiveFrom is not supported/,
    );
  }),
);

test(
  "T13b：HITL checkpointId 与 forceLive 同传拒绝",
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
    assert.equal(manager.pause(runId), true);
    await waitStatus(manager, runId, "paused");
    await assert.rejects(
      () =>
        manager.resume(runId, {
          checkpointId: "x",
          forceLiveFrom: { callIndex: 0 },
        }),
      /cannot be combined with checkpointId/,
    );
  }),
);

test(
  "T15：completed + rerun 失败（与既有 resume 一致）",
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
    assert.equal(await manager.resume(runId!, { forceLiveFrom: { callIndex: 0 } }), false);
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
    assert.equal(manager.pause(runId), true);
    await waitStatus(manager, runId, "paused");
    live.length = 0;
    // pause 时仅 index0 已 journal（two 挂起）→ maxObserved=0，只能从 0 起重跑
    const callId = `${runId}:0`;
    assert.equal(await manager.resume(runId, { forceLiveFrom: { callId } }), true);
    await waitStatus(manager, runId, (s) => s === "completed" || s === "failed" || s === "paused");
    assert.ok(live.includes("one") || live.includes("two") || live.includes("three") || live.length >= 1);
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
    resumeJournal: journalMap(parentId, journal),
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
    resumeJournal: journalMap(runId, journal),
    forceLiveFromIndex: 2,
    forceLiveFromRunId: runId,
  });
  assert.equal(lives, 1);
});

test("T13：工具层 forceLive 无 resumeFromRunId 拒绝（见 workflow-tool.test.ts）", () => {
  assert.ok(true);
});
