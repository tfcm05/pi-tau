import assert from "node:assert/strict";
import test from "node:test";
import type { AgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import {
  assertAccepted, assertRejected,
  deferredAgent, fakeAgent, journaled, oneAgentScript, twoAgentScript, waitUntil, withTempCwd,
} from "../../helpers/manager-fixtures.js";

// ─── control("delete") tests ──────────────────────────────────────────────────

test("delete refuses a live execution without stopping it", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await waitUntil("agent is running", () => manager.getRun(runId)?.snapshot.runningCount === 1);
  assertRejected(manager.control("delete", runId), "INVALID_STATE");
  assert.equal(manager.getRun(runId)?.controller.signal.aborted, false);
  assert.equal(manager.getPersistence().load(runId)?.status, "running");
  agent.resolve();
  await promise;
  assertAccepted(manager.control("delete", runId), "settled run should be deletable",
    { action: "delete", runId, state: "deleted" });
  assert.equal(manager.getRun(runId), undefined);
  assert.equal(manager.getPersistence().load(runId), null);
}));

test("stop retains the lease during settlement; delete is a separate operation", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await waitUntil("agent is running", () => manager.getRun(runId)?.snapshot.runningCount === 1);
  assertAccepted(manager.control("stop", runId), "stop should be accepted", { action: "stop", runId, state: "detached" });
  assertRejected(manager.control("delete", runId), "SETTLING");
  await assert.rejects(promise, { code: WorkflowErrorCode.WORKFLOW_INTERRUPTED });
  assertAccepted(manager.control("delete", runId), "settled run should be deletable",
    { action: "delete", runId, state: "deleted" });
  assert.equal(manager.getPersistence().load(runId), null);
}));

test(
  "resume immediately after pause is not clobbered by the stale paused execution's delayed settle",
  withTempCwd(async (cwd) => {
    let secondAttempts = 0;
    const agent = {
      async run(prompt: string, options?: { signal?: AbortSignal; onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "first") {
          options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
          return "first-result";
        }
        // "second"
        secondAttempts++;
        if (secondAttempts === 1) {
          // First attempt: hang until aborted, then reject only after an
          // artificial delay, so the stale settle races the resumed execution.
          return new Promise((_resolve, reject) => {
            const fire = () => setTimeout(() => reject(new Error("aborted (delayed)")), 40);
            if (options?.signal?.aborted) fire();
            else options?.signal?.addEventListener("abort", fire, { once: true });
          });
        }
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "second-result";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(twoAgentScript);
    promise.catch(() => {});
    for (let i = 0; i < 200 && secondAttempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(secondAttempts, 1, "'second' should be in flight before pausing");

    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    // Immediately resume — races the stale execution's still-pending (delayed) rejection.
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted", { action: "rerun", runId, state: "running" });

    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const afterResume = manager.getPersistence().load(runId);
    assert.equal(afterResume?.status, "completed", "the resumed execution's outcome");

    // Wait past the stale first execution's delayed (40ms) rejection settling.
    await new Promise((resolve) => setTimeout(resolve, 80));

    const finalState = manager.getPersistence().load(runId);
    assert.equal(
      finalState?.status,
      "completed",
      "the stale execution's later settle must not clobber the resumed run's persisted state",
    );
  }),
);

test(
  "pause() -> immediate resume(): the stale (paused) execution's delayed agent rejection never emits a stray 'error' event (emitLive gate)",
  withTempCwd(async (cwd) => {
    // Same race as the resume-after-pause cases above (pause() then immediately resume(), the OLD execution's
    // 'second' agent hangs until aborted and only rejects ~40ms later), but
    // this test targets emitLive()'s isCurrent() gate directly rather than
    // persisted status: executeRun()'s own catch tail (reached when the stale
    // execution's runWorkflow() promise finally rejects) unconditionally
    // computes `usageLimitPaused` and, when it's false and an "error" listener
    // is attached, calls `this.emitLive(managed, "error", ...)`. With the gate
    // intact, isCurrent(managed) is false by then (resume() already replaced
    // this.runs's entry for runId with a brand-new managed/controller), so
    // that emit is silently dropped. Removing the isCurrent() check inside
    // emitLive() (the exact mutation this test targets) would let that stale
    // "error" event reach every listener — including, in production, the task
    // panel's failure-delivery path — for a run that has already resumed (and,
    // as asserted below, completed successfully).
    let secondAttempts = 0;
    const agent = {
      async run(prompt: string, options?: { signal?: AbortSignal; onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "first") {
          options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
          return "first-result";
        }
        secondAttempts++;
        if (secondAttempts === 1) {
          return new Promise((_resolve, reject) => {
            const fire = () => setTimeout(() => reject(new Error("stale agent rejected")), 40);
            if (options?.signal?.aborted) fire();
            else options?.signal?.addEventListener("abort", fire, { once: true });
          });
        }
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "second-result";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    const errorEvents: unknown[] = [];
    manager.on("error", (e) => errorEvents.push(e));

    const { runId, promise } = manager.startInBackground(twoAgentScript);
    promise.catch(() => {});
    for (let i = 0; i < 200 && secondAttempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(secondAttempts, 1, "'second' should be in flight before pausing");

    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted", { action: "rerun", runId, state: "running" });

    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(manager.getPersistence().load(runId)?.status, "completed", "the resumed execution completes");

    // Wait past the stale execution's delayed (40ms) rejection settling —
    // this is when its executeRun() catch tail runs and attempts the stray
    // emitLive("error", ...).
    await new Promise((resolve) => setTimeout(resolve, 80));

    assert.equal(
      errorEvents.length,
      0,
      "the stale (paused, superseded) execution's delayed rejection must never reach an 'error' listener",
    );
  }),
);

test(
  "reattach never publishes a successful result from a cancelled sibling",
  withTempCwd(async (cwd) => {
    // A slow runner ignores cancellation and returns a value. The fan-out must discard
    // that value before the run settles, both before and after reattach.
    let stragglerSettles = 0;
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "failer") {
          throw new WorkflowError("boom", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
        }
        // "straggler": a real delay, and deliberately ignores any abort
        // signal — simulating a real subagent process that doesn't
        // cooperate with cancellation.
        await new Promise((resolve) => setTimeout(resolve, 60));
        stragglerSettles++;
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "straggler-done";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});
    const stragglerEnds: unknown[] = [];
    manager.on("agentEnd", (e) => {
      if (e.label === "straggler") stragglerEnds.push(e.result);
    });

    const script = `export const meta = { name: 'stray_sibling_demo', description: 'stray sibling agent' }
const xs = await parallel([
  () => agent('failer', { label: 'failer' }),
  () => agent('straggler', { label: 'straggler' }),
])
return xs`;

    const { runId, promise } = manager.startInBackground(script);
    promise.catch(() => {});
    for (let i = 0; i < 200 && manager.getRun(runId)?.status !== "failed"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(manager.getRun(runId)?.status, "failed", "the run must fail (via 'failer')");
    assert.equal(
      manager.getRun(runId)?.controller.signal.aborted,
      false,
      "managed.controller (options.signal) itself is never aborted by a run-fatal error — only the internal runFatalController is",
    );
    const oldManaged = manager.getRun(runId);

    // The cancelled runner was allowed to finish teardown, but could not commit.
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted", { action: "rerun", runId, state: "running" });
    assert.notEqual(manager.getRun(runId), oldManaged, "resume() must have replaced the managed run object");

    await waitUntil("new execution settles", () => manager.getRun(runId)?.status === "failed");
    assert.equal(stragglerSettles, 2);
    assert.deepEqual(stragglerEnds, [null, null], "only cancellation events, never successful results");
  }),
);

test(
  "writeRunToDisk's isCurrent guard is unreachable defense-in-depth: run-fatal abort now stops a stale straggler from ever journaling",
  withTempCwd(async (cwd) => {
    // HISTORY: this test used to drive a stale schedulePersist() deferred
    // timer (the one path into writeRunToDisk() that skips persistRun()'s own
    // isCurrent guard) by having a superseded-but-never-aborted execution's
    // straggler settle and journal AFTER resume() replaced it. That trigger
    // required a run to reach "failed" WITHOUT managed.controller ever
    // aborting AND its straggler's onAgentJournal still firing after the
    // fact — exactly the gap item 1 (run-fatal abort, see
    // SharedRuntime.runFatalController in workflow.ts) closes: ANY error that
    // fails a top-level run now seals that SAME execution's shared runtime
    // before its own catch returns, so a sibling straggler within THAT
    // execution — like 'straggler' below — trips throwIfAborted() the moment
    // it resolves and NEVER reaches onAgentJournal (see the flow proven
    // below). Since onAgentJournal is schedulePersist()'s only call site,
    // there is no longer a way to construct a genuinely stale (superseded,
    // un-aborted) execution whose straggler still journals afterward — every
    // status transition that would make a run resumable (paused OR failed)
    // is now, structurally, always preceded by at least one abort signal
    // (managed.controller for pause()/stop(), or shared.runFatalController
    // for a run-fatal escape) tripping for that same execution first.
    //
    // The isCurrent() check inside writeRunToDisk() (independent of, and
    // additional to, persistRun()'s own early-return) is KEPT as
    // defense-in-depth — it costs nothing, and protects against a future
    // change that reopens a stale-journal path without anyone re-deriving
    // this whole chain of reasoning. This test now asserts the structural
    // closure directly (the straggler's result never reaches the journal at
    // all) instead of asserting a disk-write side effect that no longer has
    // a way to occur — a test that only proved "nothing happened" for a path
    // that can no longer be exercised would silently stop meaning anything.
    const agent = {
      async run(prompt: string) {
        if (prompt === "failer") {
          throw new WorkflowError("boom", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
        }
        // "straggler": settles well after 'failer' has already failed the run.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return "straggler-stale";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});
    const journaledResults: unknown[] = [];
    manager.on("agentEnd", (e: { label: string; result: unknown }) => {
      if (e.label === "straggler") journaledResults.push(e.result);
    });

    const script = `export const meta = { name: 'stray_timer_demo', description: 'stray schedulePersist timer' }
const xs = await parallel([
  () => agent('failer', { label: 'failer' }),
  () => agent('straggler', { label: 'straggler' }),
])
return xs`;

    const { runId, promise } = manager.startInBackground(script);
    promise.catch(() => {});
    for (let i = 0; i < 200 && manager.getRun(runId)?.status !== "failed"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(manager.getRun(runId)?.status, "failed");
    assert.equal(manager.getRun(runId)?.controller.signal.aborted, false, "managed.controller itself is never aborted");

    // Wait well past the OLD straggler's 30ms settle. Its result must NEVER
    // reach an agentEnd event — throwIfAborted() (tripped by run-fatal abort,
    // sealed the instant 'failer' escaped) discards it before onAgentJournal
    // (and therefore schedulePersist) is ever called.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      journaledResults.includes("straggler-stale"),
      false,
      "the old (never-aborted-by-controller) execution's straggler must never journal — run-fatal abort discards it first",
    );

    const journal = journaled(manager, runId);
    assert.ok(
      !journal.some((entry) => entry.result === "straggler-stale"),
      "the persisted journal must never contain the stale straggler's result either — schedulePersist() is only ever " +
        "called from onAgentJournal, so if the journal never sees it, no stray timer was ever scheduled for it",
    );
    // (resume()'s own correctness — including a genuinely resumed execution's
    // writes landing normally — is covered by the other resume
    // tests above; this test's whole point is the pre-resume structural
    // closure proven above, not resume() itself.)
  }),
);

test(
  "concurrent agents sharing a label get correctly attributed onAgentEnd results (never swapped)",
  withTempCwd(async (cwd) => {
    // Two agents in the same parallel() fan-out share a label ('x') — a
    // routine pattern (parallel()'s own default label is phase-scoped, not
    // per-call-unique, and authors often reuse a label across a fan-out). 'A'
    // (started first) finishes quickly; 'B' (started second) finishes much
    // later. Before keying snapshot lookups on the agent CALL's unique id
    // (see WorkflowRunOptions.onAgentEnd's `id` field in workflow.ts), the
    // manager resolved an onAgentEnd event by reverse-scanning
    // managed.snapshot.agents for the last-pushed entry with a matching label
    // AND status "running" — which, for two concurrently-running same-label
    // agents, picks whichever entry the scan happens to land on rather than
    // the one THIS event actually belongs to. Here that would misattribute
    // A's (fast) result onto B's snapshot slot (B is the last-pushed
    // still-"running" entry when A's event fires), and later attribute B's
    // (slow) result onto A's slot — a full swap.
    const agent = {
      async run(prompt: string) {
        if (prompt === "A") {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return "result-A";
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        return "result-B";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});

    const script = `export const meta = { name: 'shared_label_demo', description: 'same-label concurrency' }
const xs = await parallel([
  () => agent('A', { label: 'x' }),
  () => agent('B', { label: 'x' }),
])
return xs`;

    const { runId, promise } = manager.startInBackground(script);
    promise.catch(() => {});

    // 等到「A(~5ms) 已完成、B(~150ms) 仍在飞」那个窗口。原先只是 sleep 50ms：
    // agent 挪进 worker 线程后，50ms 时两个 agent 可能都还没登记进快照，解构
    // 直接拿到 undefined（本用例此前就红在 reading 'label' of undefined）。
    await waitUntil(
      "A settled while B still in flight",
      () => {
        const live = manager.getSnapshot(runId);
        return (
          !!live &&
          live.agents.length >= 2 &&
          live.agents[0]?.status === "done" &&
          live.agents[1]?.status === "running"
        );
      },
      2000,
    );
    const midSnapshot = manager.getSnapshot(runId);
    assert.ok(midSnapshot, "run must still be live at this point");
    if (!midSnapshot) throw new Error("unreachable");
    const [firstAgent, secondAgent] = midSnapshot.agents;
    assert.equal(firstAgent.label, "x");
    assert.equal(secondAgent.label, "x");
    assert.equal(firstAgent.status, "done", "the first-started agent (A) has already finished");
    assert.equal(firstAgent.result, "result-A", "A's own result must land on A's own snapshot entry");
    assert.equal(secondAgent.status, "running", "the second-started agent (B) is still genuinely in flight");

    // 等 B 也结算，再核对最终归属仍正确。
    await waitUntil(
      "both agents settled",
      () => {
        const live = manager.getSnapshot(runId);
        return !!live && live.agents.length >= 2 && live.agents.every((entry) => entry.status === "done");
      },
      2000,
    );
    const finalSnapshot = manager.getSnapshot(runId);
    assert.equal(finalSnapshot?.agents[0].result, "result-A", "A's slot must still hold A's result");
    assert.equal(finalSnapshot?.agents[1].result, "result-B", "B's slot must hold B's own result, not A's");
  }),
);

test(
  "control delete removes the persisted journal entries",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId } = manager.startInBackground(oneAgentScript);
    // Wait for completion
    await new Promise((r) => setTimeout(r, 2500));

    assertAccepted(manager.control("delete", runId), "delete should be accepted",
      { action: "delete", runId, state: "deleted" });

    // Verify persistence file is gone by checking listRuns
    const runs = manager.listRuns();
    assert.equal(runs.length, 0, "no persisted runs should remain after delete");
  }),
);


// ─── control("delete") 必须通知 watcher ────────────────────────────────────────
//
// `/workflows <runId>` 的 watchRun() 会挂上进度与终结两组监听器，靠 FINAL_EVENTS
// 里的某个事件来收尾（摘监听器 + 清状态行）。删除过去**一个事件都不发**，
// 于是一个被删除的运行会让它那份监听器永久泄漏、状态行永远挂着——而删除
// 恰恰是最需要通知的场景（运行从盘上消失了，不会再有任何后续事件）。

test(
  "control delete 发出 deleted 事件，让 watcher 能收尾而不是永久泄漏监听器",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    manager.on("error", () => {});
    const { runId } = await manager.startInBackground(oneAgentScript);
    await waitUntil("run completes", () => manager.getRun(runId)?.status === "completed");

    // 模拟 watchRun：挂一组监听器，等 deleted 来收尾。
    const seen: string[] = [];
    const onDeleted = (e: { runId?: string }) => {
      if (e?.runId === runId) seen.push("deleted");
    };
    manager.on("deleted", onDeleted);
    const before = manager.listenerCount("deleted");

    assertAccepted(manager.control("delete", runId), "delete should be accepted", { action: "delete", runId });
    assert.deepEqual(seen, ["deleted"], "删除必须通知 watcher，否则它的监听器与状态行永远留在那里");
    assert.equal(manager.listenerCount("deleted"), before, "监听器数不变（本测试自己持有那一份）");
    manager.off("deleted", onDeleted);
  }),
);

test(
  "control delete 对只在内存里的运行也发 deleted（盘上文件已被外部删掉时）",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    manager.on("error", () => {});
    const { runId } = await manager.startInBackground(oneAgentScript);
    await waitUntil("run completes", () => manager.getRun(runId)?.status === "completed");

    // 外部把文件删掉：persistence.delete() 会返回 false，但“这个运行没了”这个
    // 生命周期事实仍然成立——watcher 需要的正是它。
    manager.getPersistence().delete(runId);
    const seen: string[] = [];
    manager.on("deleted", (e: { runId?: string }) => seen.push(e.runId ?? ""));

    assert.equal(manager.control("delete", runId).kind, "accepted", "仍有内存条目需要删除");
    assert.deepEqual(seen, [runId], "内存里有这个运行就必须发事件：生命周期事实优先于文件是否还在");
  }),
);

test(
  "control delete 对不存在的运行不发 deleted（没有生命周期事实可报）",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const seen: string[] = [];
    manager.on("deleted", (e: { runId?: string }) => seen.push(e.runId ?? ""));
    assertRejected(manager.control("delete", "nonexistent"), "NOT_FOUND");
    assert.deepEqual(seen, [], "从未存在过的运行没有可通知的 watcher");
  }),
);
