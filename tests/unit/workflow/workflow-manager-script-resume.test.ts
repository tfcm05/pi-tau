import assert from "node:assert/strict";
import test from "node:test";
import type { AgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import {
  assertAccepted, assertRejected,
  deferredAgent, fakeAgent, journaled, oneAgentScript, waitUntil, withTempCwd,
} from "../../helpers/manager-fixtures.js";

// ─── Edited-script resume (cached-prefix reuse / model iteration) ───────────────
// resume(runId, { script }) lets the orchestrating model re-run with an EDITED
// script: the unchanged agent() prefix replays from the journal (cache hit), and
// the first edited/new call — plus everything after — re-runs live. resume(runId)
// with NO opts stays backward-compatible (uses the persisted script), so
// auto-resume (UsageLimitScheduler calls resume(runId)) is unaffected.

const editResumeScriptV1 = `export const meta = { name: 'edit_resume', description: 'two agents' }
const a = await agent('FIRST', { label: 'first' })
const b = await agent('SECOND-ORIGINAL', { label: 'second' })
return { a, b }`;

/** Runner that records prompts and pauses (usage limit) on the original 2nd prompt. */
function editResumeRunner() {
  const seen: string[] = [];
  const state = { failOriginalSecond: true };
  return {
    seen,
    state,
    runner: {
      async run(prompt: string) {
        seen.push(prompt);
        if (prompt.includes("SECOND-ORIGINAL") && state.failOriginalSecond) {
          throw new WorkflowError("usage limit reached", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
            limitKind: "quota-exhausted",
            resetHint: "Resets soon",
          });
        }
        return `ran:${prompt}`;
      },
    },
  };
}

test(
  "changing the workflow definition requires a confirmed root rerun, even when the first fingerprint is unchanged",
  withTempCwd(async (cwd) => {
    const { seen, runner } = editResumeRunner();
    const manager = new WorkflowManager({ cwd, agent: runner });
    manager.on("detached", () => {});
    manager.on("error", () => {});

    // First run: agent 1 completes + journals, agent 2 hits a usage limit -> paused.
    const { runId, promise } = manager.startInBackground(editResumeScriptV1);
    await promise.catch(() => {});
    assert.equal(manager.getRun(runId)?.status, "detached", "run pauses on the usage limit");
    assert.ok(journaled(manager, runId).length >= 1, "agent 1 should be journaled");

    // Resume with an EDITED script: agent 1 unchanged, agent 2's prompt changed.
    const editResumeScriptV2 = `export const meta = { name: 'edit_resume', description: 'two agents' }
const a = await agent('FIRST', { label: 'first' })
const b = await agent('SECOND-EDITED', { label: 'second' })
return { a, b }`;

    const seenBeforeResume = seen.length;
    // 改脚本改变定义，只能是显式 rerun；`reattachRun` 用 expectedDefinition 核对并拒绝。
    assertRejected(await manager.reattachRun(runId, { expectedDefinition: { script: editResumeScriptV2 } }),
      "DEFINITION_CHANGED");
    assertAccepted(await manager.rerun(runId, { script: editResumeScriptV2 }, async (request) => {
      assert.match(request.message, /整个根帧/);
      return true;
    }), "resume with edited script should succeed", { action: "rerun", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));

    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.status, "completed", "resumed run completes");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.a, "ran:FIRST");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.b, "ran:SECOND-EDITED", "edited agent 2 re-runs live");

    assert.deepEqual(seen.slice(seenBeforeResume), ["FIRST", "SECOND-EDITED"]);
    const disk = manager.getPersistence();
    assert.deepEqual(disk.readJournal(runId)?.map((item) => item.executionSeq), [1, 1]);

    // The edited script is persisted, so a later resume sees it.
    const persistedAfter = manager.listRuns().find((r) => r.runId === runId);
    assert.match(persistedAfter?.script ?? "", /SECOND-EDITED/, "edited script is persisted");
  }),
);

test(
  "confirmed rerun without a script override uses the persisted script",
  withTempCwd(async (cwd) => {
    const { seen, state, runner } = editResumeRunner();
    const manager = new WorkflowManager({ cwd, agent: runner });
    manager.on("detached", () => {});
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(editResumeScriptV1);
    await promise.catch(() => {});
    assert.equal(manager.getRun(runId)?.status, "detached");

    // Confirm dispatch of the second call without changing the persisted script.
    state.failOriginalSecond = false;
    const seenBeforeResume = seen.length;
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, async () => true),
      "confirmed rerun should be accepted", { action: "rerun", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));

    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.status, "completed");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.a, "ran:FIRST", "agent 1 still replays from journal");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.b, "ran:SECOND-ORIGINAL", "persisted (unedited) script runs agent 2");

    const promptsDuringResume = seen.slice(seenBeforeResume);
    assert.ok(!promptsDuringResume.includes("FIRST"), "agent 1 replayed from journal");
    assert.ok(promptsDuringResume.includes("SECOND-ORIGINAL"), "persisted script's original agent 2 re-ran");
  }),
);

/** Runner that records prompts and pauses (usage limit) on a third, later call. */
function nestedPauseResumeRunner() {
  const seen: string[] = [];
  const state = { failThird: true };
  return {
    seen,
    state,
    runner: {
      async run(prompt: string) {
        seen.push(prompt);
        if (prompt === "third-call" && state.failThird) {
          throw new WorkflowError("usage limit reached", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
            limitKind: "quota-exhausted",
            resetHint: "Resets soon",
          });
        }
        return `ran:${prompt}`;
      },
    },
  };
}

test(
  "nested and root index-zero checkpoints keep distinct identities; an unproven nested cut widens to the root",
  withTempCwd(async (cwd) => {
    // Both frames admit callIndex 0. The committed projection cannot deduplicate by index alone.
    const { seen, state, runner } = nestedPauseResumeRunner();
    const manager = new WorkflowManager({ cwd, agent: runner });
    manager.on("detached", () => {});
    manager.on("error", () => {});

    const script = `export const meta = { name: 'nested_pause_resume', description: 'nested resume' }
const inner = await workflow(\`
  export const meta = { name: 'nested_pause_resume_inner', description: 'inner' }
  const x = await agent('inner-call', { label: 'inner' })
  return x
\`, {})
const outer = await agent('outer-call', { label: 'outer' })
const third = await agent('third-call', { label: 'third' })
return { inner, outer, third }`;

    // First run: the nested child's index-0 call AND the parent's own
    // index-0 call both complete and journal; the parent's third call hits
    // a usage limit -> run pauses.
    const { runId, promise } = manager.startInBackground(script);
    await promise.catch(() => {});
    assert.equal(manager.getRun(runId)?.status, "detached", "run pauses on the third call's usage limit");
    assert.equal(seen.filter((p) => p === "inner-call").length, 1, "the nested child's agent ran once before pause");
    assert.equal(seen.filter((p) => p === "outer-call").length, 1, "the parent's own agent ran once before pause");

    assert.equal(
      journaled(manager, runId).length,
      2,
      "BOTH the child's and the parent's completed index-0 calls must be journaled — neither may have evicted the other",
    );

    const disk = manager.getPersistence();
    assert.deepEqual(disk.readJournal(runId)?.map(({ runId: frame, index }) => [frame, index]), [[`${runId}-nested1`, 0], [runId, 0]]);
    state.failThird = false;
    const seenBeforeResume = seen.length;
    assertAccepted(await manager.reattachRun(runId), "clean nested prefix should reattach",
      { action: "reattach", runId, state: "running" });
    await waitUntil("nested recovery stops at the unproven boundary", () => disk.loadCommitted(runId)?.pauseReason === "recovery_confirmation");
    assert.equal(disk.loadCommitted(runId)?.errorCode, "RECOVERY_CONFIRMATION_REQUIRED");
    assert.deepEqual(seen.slice(seenBeforeResume), []);
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callId: `${runId}-nested1:0` } }, async (request) => {
      assert.match(request.message, /整个根帧/);
      return true;
    }), "confirmed root rerun should be accepted", { action: "rerun", runId, state: "running" });
    await waitUntil("root rerun completes", () => manager.getRun(runId)?.status === "completed");
    assert.deepEqual(seen.slice(seenBeforeResume), ["inner-call", "outer-call", "third-call"]);
    assert.ok(disk.readJournal(runId)?.every((item) => item.executionSeq === 2));
  }),
);

// ═══════════════════════════════════════════════════════════════════════════
// `runs` map eviction (run-level analog of the subagent memory-retention
// mitigation): terminal runs' in-memory ManagedRun (agents array, journal,
// snapshot) must not accumulate forever, but resume must keep
// working against persisted state once a run's in-memory copy is gone.
// ═══════════════════════════════════════════════════════════════════════════

test(
  "completed runs beyond maxTerminalRunsInMemory are evicted from the in-memory map, but stay listable via listRuns()",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent(), maxTerminalRunsInMemory: 2 });
    const runIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await manager.runSync(oneAgentScript);
      assert.ok(result.runId);
      runIds.push(result.runId as string);
    }

    // Only the 2 most recent terminal runs still have a live ManagedRun.
    assert.equal(manager.getRun(runIds[0]), undefined, "oldest completed run's in-memory state is evicted");
    assert.equal(manager.getRun(runIds[1]), undefined, "2nd oldest completed run's in-memory state is evicted");
    assert.ok(manager.getRun(runIds[2]), "3rd run (within the cap) is still in memory");
    assert.ok(manager.getRun(runIds[3]), "most recent run is still in memory");

    // But every run is still reachable via listRuns() (backed by persistence)
    // — eviction from the in-memory map must never mean "the run vanished".
    const listed = manager
      .listRuns()
      .map((r) => r.runId)
      .sort();
    assert.deepEqual(listed, [...runIds].sort(), "all runs remain listable after eviction");
    for (const id of runIds) {
      const persisted = manager.listRuns().find((r) => r.runId === id);
      assert.equal(persisted?.status, "completed");
      assert.equal(persisted?.agents[0]?.status, "done", "persisted agent detail survives eviction too");
    }
  }),
);

test(
  "eviction never removes a running or paused run's in-memory entry, however many terminal runs pile up around it (separate managers, no queue pressure)",
  withTempCwd(async (cwd) => {
    const held = deferredAgent();
    // A dedicated manager for the long-running run so its agent (never
    // resolving until we say so) doesn't block the terminal runs below.
    const runningManager = new WorkflowManager({ cwd, agent: held.runner, maxTerminalRunsInMemory: 1 });
    const { runId: runningId, promise: runningPromise } = runningManager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(runningManager.getRun(runningId)?.status, "running");

    // Detach a second run so it stays in memory as "detached".
    const pausedManager = new WorkflowManager({ cwd, agent: held.runner, maxTerminalRunsInMemory: 1 });
    const { runId: pausedId } = pausedManager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(pausedManager.control("detach", pausedId), "detach should be accepted",
      { action: "detach", runId: pausedId, state: "detached" });
    assert.equal(pausedManager.getRun(pausedId)?.status, "detached");

    // Now complete several terminal runs on a manager with a tiny cap and
    // confirm neither the running nor the paused run's manager evicted them
    // (they're on other manager instances, but exercises the same in-process
    // eviction path with a maximally aggressive cap of 1).
    const busyManager = new WorkflowManager({ cwd, agent: fakeAgent(), maxTerminalRunsInMemory: 1 });
    for (let i = 0; i < 3; i++) {
      await busyManager.runSync(oneAgentScript);
    }

    assert.equal(runningManager.getRun(runningId)?.status, "running", "the running run's entry survives eviction");
    assert.equal(pausedManager.getRun(pausedId)?.status, "detached", "the paused run's entry survives eviction");

    held.resolve();
    await runningPromise.catch(() => {});
  }),
);

test(
  "recordTerminalRun's status re-validation guard: a resumed (live, running) run survives an overflow triggered by its OWN stale queue entry",
  withTempCwd(async (cwd) => {
    // Repro for the guard's necessity (single manager, real queue pressure —
    // unlike the cross-manager test above, which has no queue interaction at
    // all and is structurally unable to catch this class of bug):
    //
    //  1. Run A fails -> terminalRunQueue = [A].
    //  2. A is resumed -> a FRESH, live ManagedRun replaces the map entry for
    //     "A" (status "running"), but the STALE "A" queue entry from step 1
    //     is still sitting at the front of terminalRunQueue.
    //  3. Run B terminates -> recordTerminalRun("B") pushes the queue over
    //     maxTerminalRunsInMemory (1), so it shifts the front — the STALE "A"
    //     entry — and must decide whether to evict.
    //
    // Without the guard (evict unconditionally on shift), the LIVE, still-
    // running resumed run A is deleted from `runs` — its eventual settle
    // then fails isCurrent(), silently skipping the final persist AND lease
    // release (run stuck "running" on disk forever, lease leaked). With the
    // guard, recordTerminalRun() re-reads the CURRENT entry for "A" at
    // eviction time, sees status "running" (not terminal), and skips it.
    let aAttempts = 0;
    let aSecondAttemptInFlight = false;
    let resolveHang: ((v: unknown) => void) | undefined;
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "A1") {
          aAttempts++;
          if (aAttempts === 1) {
            throw new WorkflowError("fatal agent error", WorkflowErrorCode.AGENT_EXECUTION_ERROR, {
            });
          }
          // Second attempt (post-resume): hang so A stays "running" in
          // memory while B's overflow fires — exactly the window the bug
          // needs to matter.
          return new Promise((resolve) => {
            aSecondAttemptInFlight = true;
            resolveHang = resolve;
          });
        }
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "ok";
      },
    };
    const manager = new WorkflowManager({ cwd, agent, maxTerminalRunsInMemory: 1 });
    manager.on("error", () => {});

    const scriptA = `export const meta = { name: 'run_a', description: 'a' }
const a = await agent('A1', { label: 'a' })
return { a }`;
    const scriptB = `export const meta = { name: 'run_b', description: 'b' }
const b = await agent('B1', { label: 'b' })
return { b }`;

    // 1. A fails -> enqueued (terminal), still evictable in principle.
    const { runId: runAId, promise: aPromise } = manager.startInBackground(scriptA);
    await aPromise.catch(() => {});
    assert.equal(manager.getRun(runAId)?.status, "failed");

    // 2. Resume A: a fresh, live ManagedRun replaces the map entry; the old
    // queue entry for "A" is now stale (still at the front of the queue).
    assertAccepted(await manager.rerun(runAId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "resumed run A should be accepted", { action: "rerun", runId: runAId, state: "running" });
    assert.equal(manager.getRun(runAId)?.status, "running", "resumed run A is live and running (hung on attempt 2)");

    // 3. B terminates -> overflows the cap (1), shifting the stale "A" entry.
    const { promise: bPromise } = manager.startInBackground(scriptB);
    await bPromise.catch(() => {});

    // The guard must have refused to evict the LIVE, running resumed A.
    assert.ok(manager.getRun(runAId), "the guard must protect the live resumed run A from its own stale queue entry");
    assert.equal(manager.getRun(runAId)?.status, "running");

    // Clean up the hung agent so nothing keeps the process alive, and prove
    // the surviving entry settles normally afterward. 必须等第二次 agent 调用
    // 真正进入宿主（挂上 resolveHang）再解锁——在完整套件负载下 worker 启动
    // 可能稍有延迟，提前 resolve 会让那个 Promise 永远 pending。
    await waitUntil(
      "A's second agent attempt is in flight",
      () => aSecondAttemptInFlight,
      6000,
    );
    resolveHang?.("done");
    await waitUntil(
      "guarded run A completes after the overflow",
      () => manager.getRun(runAId)?.status === "completed",
      6000,
    );
    assert.equal(manager.getRun(runAId)?.status, "completed", "the protected entry still settles correctly");
  }),
);

test(
  "settled quota detachments evict only other detachments, not completed runs",
  withTempCwd(async (cwd) => {
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "P1") {
          throw new WorkflowError(
            "Codex usage limit reached (plus plan). Resets in ~3h.",
            WorkflowErrorCode.PROVIDER_USAGE_LIMIT,
            { limitKind: "quota-exhausted", resetHint: "Resets in ~3h" },
          );
        }
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "ok";
      },
    };
    const manager = new WorkflowManager({ cwd, agent, maxTerminalRunsInMemory: 1 });
    manager.on("error", () => {});
    manager.on("detached", () => {});

    const scriptT = `export const meta = { name: 'run_t', description: 't' }
const t = await agent('T1', { label: 't' })
return { t }`;
    const scriptP = `export const meta = { name: 'run_p', description: 'p' }
const p = await agent('P1', { label: 'p' })
return { p }`;

    const t = await manager.runSync(scriptT);
    const tId = t.runId as string;
    assert.equal(manager.getRun(tId)?.status, "completed");

    const { runId: pId, promise: pPromise } = manager.startInBackground(scriptP);
    await pPromise.catch(() => {});
    assert.equal(manager.getRun(pId)?.status, "detached");

    const newer = manager.startInBackground(scriptP);
    await assert.rejects(newer.promise, { code: WorkflowErrorCode.PROVIDER_USAGE_LIMIT });
    assert.equal(manager.getRun(pId), undefined, "the detached snapshot cap also applies to quota waits");
    assert.equal(manager.getPersistence().loadPreview(pId)?.pauseReason, "usage_limit");
    assert.equal(manager.getRun(newer.runId)?.status, "detached");
    assert.equal(manager.getRun(tId)?.status, "completed", "detachments do not use the terminal snapshot cache");
  }),
);

test(
  "confirmed rerun succeeds after eviction (reads persisted state, not the map)",
  withTempCwd(async (cwd) => {
    // An exhausted call leaves a failed, evictable and resumable run.
    const failingAgent = {
      async run() {
        throw new WorkflowError("fatal agent error", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
      },
    };
    const manager = new WorkflowManager({ cwd, agent: failingAgent, maxTerminalRunsInMemory: 1 });
    manager.on("error", () => {});

    const first = await manager.runSync(oneAgentScript).catch((e) => e);
    void first;
    const evictedRunId = manager.listRuns()[0]?.runId as string;

    // Push it out of the in-memory cap with more failing runs.
    for (let i = 0; i < 2; i++) {
      await manager.runSync(oneAgentScript).catch(() => {});
    }
    assert.equal(manager.getRun(evictedRunId), undefined, "the run's in-memory entry has been evicted");

    // Fix the agent so the resumed attempt succeeds, then resume the evicted run.
    const succeedingAgent = fakeAgent();
    const manager2 = new WorkflowManager({ cwd, agent: succeedingAgent, maxTerminalRunsInMemory: 1 });
    assertAccepted(await manager2.rerun(evictedRunId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "resume works purely from persisted state even though the in-memory copy is gone",
      { action: "rerun", runId: evictedRunId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(manager2.listRuns().find((r) => r.runId === evictedRunId)?.status, "completed");
  }),
);

test(
  "宿主信号留下可恢复的中断",
  withTempCwd(async (cwd) => {
    // 中断：外部信号中止，journal 里那笔已完成调用仍然有效，从头重跑会白丢它。
    const interruptedAgent = deferredAgent();
    const m1 = new WorkflowManager({ cwd, agent: interruptedAgent.runner });
    m1.on("error", () => {});
    const ac = new AbortController();
    const p1 = m1.runSync(oneAgentScript, undefined, { externalSignal: ac.signal }).catch(() => {});
    await waitUntil("run starts", () => m1.listRuns().some((r) => r.status === "running"));
    const interruptedId = m1.listRuns()[0]?.runId as string;
    ac.abort();
    interruptedAgent.resolve("done");
    await p1;

    const interrupted = m1.listRuns().find((r) => r.runId === interruptedId);
    assert.equal(interrupted?.status, "aborted");
    assert.equal(interrupted?.errorCode, WorkflowErrorCode.WORKFLOW_INTERRUPTED);
    assertAccepted(
      await m1.reattachRun(interruptedId),
      "中断保留完整前缀，应能按 journal 续跑而不是从头开始",
      { action: "reattach", runId: interruptedId, state: "running" },
    );


  }),
);
