import assert from "node:assert/strict";
import test from "node:test";
import type { AgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, assertRejected, deferredAgent, fakeAgent, journaled, oneAgentScript, withTempCwd } from "../../helpers/manager-fixtures.js";

// ─── Abort propagation tests ───────────────────────────────────────────────────

test(
  "abort via externalSignal propagates through workflow execution and yields WorkflowError",
  withTempCwd(async (cwd) => {
    const ac = new AbortController();
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    let errorEmitted = false;
    manager.on("error", () => {
      errorEmitted = true;
    });

    // runSync with externalSignal links the abort controller to the manager
    const runPromise = manager.runSync(oneAgentScript, undefined, {
      externalSignal: ac.signal,
    });

    // Let the agent start (deferred, so it hangs inside agentRunner.run())
    await new Promise((r) => setTimeout(r, 2500));

    // Abort from outside — this triggers managed.controller.abort()
    ac.abort();

    // Resolve the deferred agent so the in-flight agent completes,
    // then throwIfAborted() fires and the error propagates.
    da.resolve("done");

    try {
      await runPromise;
      assert.fail("runSync should have thrown on abort");
    } catch (err) {
      assert.ok(err instanceof WorkflowError, "error should be WorkflowError");
      assert.equal(
        (err as WorkflowError).code,
        WorkflowErrorCode.WORKFLOW_INTERRUPTED,
        "external interruption must not be reported as user stop",
      );
      assert.equal(err.retryable, false, "control must not be retried");
    }

    assert.equal(errorEmitted, true, "manager should emit 'error' event on abort");
  }),
);

test(
  "abort via externalSignal does not crash Pi (no uncaught exception)",
  withTempCwd(async (cwd) => {
    const ac = new AbortController();
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    let uncaughtFromTest: Error | null = null;
    const errorHandler = (err: Error) => {
      uncaughtFromTest = err;
    };
    process.on("uncaughtException", errorHandler);

    try {
      const runPromise = manager.runSync(oneAgentScript, undefined, {
        externalSignal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 2500));
      ac.abort();
      da.resolve("done");

      try {
        await runPromise;
      } catch {
        // Expected — abort throws WorkflowError
      }

      // Give microtasks a chance to settle
      await new Promise((r) => setTimeout(r, 2500));

      assert.equal(uncaughtFromTest, null, "abort should NOT produce an uncaught exception");
    } finally {
      process.off("uncaughtException", errorHandler);
    }
  }),
);

test(
  "abort mid-way through multi-agent workflow: remaining agents are skipped",
  withTempCwd(async (cwd) => {
    // Per-call deferred agent: each call to run() gets its own promise.
    const resolves: Array<(v: unknown) => void> = [];
    let callIdx = 0;
    const multiDa = {
      resolve(idx: number, v: unknown = "done") {
        resolves[idx]?.(v);
      },
      runner: {
        async run(_prompt: string, _options?: { onUsage?: (u: AgentUsage) => void }) {
          const idx = callIdx++;
          return new Promise((resolve) => {
            resolves[idx] = resolve;
          });
        },
      },
    };

    const manager = new WorkflowManager({ cwd, agent: multiDa.runner });
    manager.on("error", () => {});

    const twoAgentScript = `export const meta = { name: 'two_agent', description: 'two agents test' }
const a = await agent('first', { label: 'first' })
const b = await agent('second', { label: 'second' })
return { a, b }`;

    const { runId, promise } = manager.startInBackground(twoAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Let agent 1 complete (gets journaled)
    multiDa.resolve(0, "first-done");
    // Wait for agent 1's result to be journaled and agent 2 to start
    await new Promise((r) => setTimeout(r, 2500));

    // Stop the run while agent 2 is in-flight
    assertAccepted(manager.control("stop", runId), "stop should succeed", { action: "stop", runId, state: "detached" });

    // Resolve agent 2 so the abort/throwIfAborted path executes
    multiDa.resolve(1, "second-done");
    await promise.catch(() => {});

    // Verify the run is aborted
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "manual stop preserves progress");

    // Verify the error is a WorkflowError
    const managedRun = manager.getRun(runId);
    assert.ok(managedRun?.error instanceof WorkflowError, "error should be instance of WorkflowError");
    assert.equal((managedRun.error as WorkflowError).code, WorkflowErrorCode.WORKFLOW_INTERRUPTED);
  }),
);


// ─── Stop tests ────────────────────────────────────────────────────────────────

test(
  "stop after an in-place pause ends the execution, retaining the run",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause first
    assertAccepted(manager.control("pause", runId), "pause should succeed", { action: "pause", runId, state: "running" });
    assert.equal(manager.getRun(runId)?.status, "running");

    // Then stop the paused run
    assertAccepted(manager.control("stop", runId), "stop should succeed on a detached run",
      { action: "stop", runId, state: "detached" });
    assert.equal(manager.getRun(runId)?.status, "detached");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "stop emits 'stopped' event with runId",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    let stoppedEvent: { runId: string } | null = null;
    manager.on("stopped", (ev: { runId: string }) => {
      stoppedEvent = ev;
    });

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(manager.control("stop", runId), "stop should succeed", { action: "stop", runId });

    assert.ok(stoppedEvent, "stopped event should fire");
    // stoppedEvent 在事件回调里赋值，TS 不跟踪回调内的写入，读点会被窄化成
    // never；cast 只在读点，声明处的类型仍然是真相。
    assert.equal((stoppedEvent as { runId: string } | null)?.runId, runId);

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "a second stop is rejected as INVALID_STATE",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    assertAccepted(manager.control("stop", runId), "first stop should succeed", { action: "stop", runId });
    assertRejected(manager.control("stop", runId), "INVALID_STATE");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);


// ─── Pause tests ───────────────────────────────────────────────────────────────

test(
  "pause emits 'paused' event with runId",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    let pausedEvent: { runId: string } | null = null;
    manager.on("detached", (ev: { runId: string }) => {
      pausedEvent = ev;
    });

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(manager.control("detach", runId), "detach should succeed", { action: "detach", runId });

    assert.ok(pausedEvent, "paused event should fire");
    assert.equal((pausedEvent as { runId: string } | null)?.runId, runId);

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "detach is rejected for an already-stopped run",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    manager.control("stop", runId);
    assertRejected(manager.control("detach", runId), "INVALID_STATE");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "a second detach is rejected as INVALID_STATE",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    assertAccepted(manager.control("detach", runId), "first detach should succeed", { action: "detach", runId });
    assertRejected(manager.control("detach", runId), "INVALID_STATE");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);


// ─── Resume tests ──────────────────────────────────────────────────────────────

test(
  "resume full cycle: pause then resume then complete",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise: origPromise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause while the deferred agent is in-flight
    assertAccepted(manager.control("detach", runId), "pause should succeed", { action: "detach", runId, state: "detached" });
    assert.equal(manager.getRun(runId)?.status, "detached");

    // Resume — replays journal (empty for single-agent that never completed) and
    // re-runs the live agent with a fresh (non-aborted) controller. Restarting an
    // interrupted agent is a rerun request, never an implicit reattach upgrade.
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "resume should succeed", { action: "rerun", runId, state: "running" });

    // The resumed run should be running
    assert.equal(manager.getRun(runId)?.status, "running", "resumed run should be running");

    // Resolve the deferred agent so the resumed run's agent completes
    da.resolve("resumed-done");

    // The original promise will reject (its controller was aborted). Suppress it.
    await origPromise.catch(() => {});

    // Wait for the resumed run to complete
    await new Promise((r) => setTimeout(r, 2500));

    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.status, "completed", "resumed run should complete successfully");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.a, "resumed-done", "resumed run should have the agent result");

    // The run should also appear in listRuns as completed
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "completed");
  }),
);

test(
  "resume with journal replay replays completed agents and runs remaining live",
  withTempCwd(async (cwd) => {
    // Use a multi-agent workflow: agent 1 completes before pause (gets journaled),
    // agent 2 runs live after resume.
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const twoAgentScript = `export const meta = { name: 'two_agent', description: 'two agents test' }
const a = await agent('first', { label: 'first' })
const b = await agent('second', { label: 'second' })
return { a, b }`;

    const { runId, promise: origPromise } = manager.startInBackground(twoAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Let agent 1 complete
    da.resolve("first-result");
    await new Promise((r) => setTimeout(r, 2500));

    // Agent 1 should have completed and been journaled. Pause.
    const paused = manager.control("detach", runId);
    const statusAtPause = manager.getRun(runId)?.status;

    if (paused.kind === "accepted") {
      assert.equal(statusAtPause, "detached");

      // Journal should have at least agent 1's entry
      assert.ok(journaled(manager, runId).length >= 1, "journal should have at least one entry");

      // Resume — the interrupted agent is a rerun target, not a plain rebuild.
      assertAccepted(await manager.reattachRun(runId), "rebuild should be accepted", { action: "reattach", runId });

      // Wait for resumed run to complete (agent 1 replayed from journal, agent 2 live)
      await new Promise((r) => setTimeout(r, 2500));

      const finalRun = manager.getRun(runId);
      assert.equal(finalRun?.status, "completed", "resumed multi-agent run should complete");
      assert.equal((finalRun?.result?.result as Record<string, unknown>)?.a, "first-result");
    }

    await origPromise.catch(() => {});
  }),
);

test(
  "a provider usage limit pauses the run (not failed) and is resumable, replaying the journal",
  withTempCwd(async (cwd) => {
    let limitActive = true;
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string) {
          if (prompt.includes("second") && limitActive) {
            throw new WorkflowError(
              "Codex usage limit reached (plus plan). Resets in ~3h.",
              WorkflowErrorCode.PROVIDER_USAGE_LIMIT,
              { limitKind: "quota-exhausted", resetHint: "Resets in ~3h" },
            );
          }
          return prompt.includes("first") ? "first-result" : "second-result";
        },
      },
    });
    const pausedEvents: Array<{ runId: string; reason?: string; resetHint?: string }> = [];
    manager.on("detached", (e: { runId: string; reason?: string; resetHint?: string }) => pausedEvents.push(e));

    const twoAgentScript = `export const meta = { name: 'quota_demo', description: 'two agents' }
const a = await agent('first', { label: 'first' })
const b = await agent('second', { label: 'second' })
return { a, b }`;

    const { runId, promise } = manager.startInBackground(twoAgentScript);
    await promise.catch(() => {}); // settles: rejects with PROVIDER_USAGE_LIMIT

    // The run is checkpointed as paused, not failed.
    assert.equal(manager.getRun(runId)?.status, "detached");
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached");
    assert.equal(persisted?.pauseReason, "usage_limit");
    assert.equal(persisted?.resetHint, "Resets in ~3h");
    assert.ok(journaled(manager, runId).length >= 1, "agent 1's result should be journaled");

    // A 'paused' event with reason usage_limit fired (not 'error').
    assert.equal(pausedEvents.length, 1);
    assert.equal(pausedEvents[0].reason, "usage_limit");
    assert.equal(pausedEvents[0].resetHint, "Resets in ~3h");

    // After the budget refills, resume replays agent 1 and runs agent 2 live to completion.
    limitActive = false;
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, async () => true),
      "resume after the limit clears", { action: "rerun", runId, state: "running" });
    await new Promise((r) => setTimeout(r, 2500));
    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.status, "completed", "resumed run completes once the limit clears");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.a, "first-result");
    assert.equal((finalRun?.result?.result as Record<string, unknown>)?.b, "second-result");
  }),
);

test(
  "an exhausted agent failure fails the run without pausing it for quota",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          throw new WorkflowError("schema bad", WorkflowErrorCode.SCHEMA_NONCOMPLIANCE);
        },
      },
    });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await promise.catch(() => {});
    assert.equal(manager.getRun(runId)?.status, "failed");
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.pauseReason, undefined, "a real failure carries no usage-limit pause reason");
  }),
);


// ─── Event tests ───────────────────────────────────────────────────────────────

test(
  "listRuns reflects running status immediately after resume",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.control("detach", runId);

    assertAccepted(await manager.reattachRun(runId), "rebuild should be accepted", { action: "reattach", runId });
    const persisted = manager.listRuns().find((run) => run.runId === runId);

    assert.equal(persisted?.status, "running", "listRuns should show running status after resume");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "manager emits 'resumed' event on resume",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    let resumedEvent: { runId: string } | null = null;
    manager.on("reattached", (ev: { runId: string }) => {
      resumedEvent = ev;
    });

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    manager.control("detach", runId);
    await manager.reattachRun(runId);

    assert.ok(resumedEvent, "resumed event should fire");
    assert.equal((resumedEvent as { runId: string } | null)?.runId, runId);

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "manager emits 'error' event on abort with WorkflowError",
  withTempCwd(async (cwd) => {
    const ac = new AbortController();
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });

    let capturedError: { runId: string; error?: unknown } | null = null;
    manager.on("error", (ev) => {
      capturedError = ev;
    });

    const runPromise = manager.runSync(oneAgentScript, undefined, {
      externalSignal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 2500));
    ac.abort();
    da.resolve("done");

    try {
      await runPromise;
    } catch {
      /* expected */
    }

    assert.ok(capturedError, "error event should fire on abort");
    assert.ok((capturedError as { error: WorkflowError } | null)?.error instanceof WorkflowError, "error should be instance of WorkflowError");
    // 外部信号中止写 WORKFLOW_INTERRUPTED：它与用户主动 stop 的 WORKFLOW_ABORTED
    // 分开，前者仍可按 journal 续跑。
    assert.equal((capturedError as { error: WorkflowError } | null)?.error.code, WorkflowErrorCode.WORKFLOW_INTERRUPTED);
  }),
);


// ─── State transition tests ─────────────────────────────────────────────────

test(
  "state transition: running -> pause -> running (pause then resume cycle)",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise: origPromise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // running -> pause -> running
    assert.equal(manager.getRun(runId)?.status, "running", "should start as running");
    assertAccepted(manager.control("detach", runId), "pause should be accepted", { action: "detach", runId });
    assert.equal(manager.getRun(runId)?.status, "detached", "should be paused after pause");

    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "resume should be accepted", { action: "rerun", runId, state: "running" });
    assert.equal(manager.getRun(runId)?.status, "running", "should be running after resume");

    // Complete the resumed run
    da.resolve("resumed-done");
    await origPromise.catch(() => {});
    await new Promise((r) => setTimeout(r, 2500));

    assert.equal(manager.getRun(runId)?.status, "completed", "should complete after resume finishes");
  }),
);

test(
  "state transition: running -> stop (direct stop while running)",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    assert.equal(manager.getRun(runId)?.status, "running");
    assertAccepted(manager.control("stop", runId), "stop should be accepted", { action: "stop", runId, state: "detached" });
    assert.equal(manager.getRun(runId)?.status, "detached");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "state transition: running -> pause -> stop (pause then stop)",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    assertAccepted(manager.control("pause", runId), "detach should be accepted", { action: "pause", runId });
    assert.equal(manager.getRun(runId)?.status, "running");

    assertAccepted(manager.control("stop", runId), "stop should be accepted", { action: "stop", runId, state: "detached" });
    assert.equal(manager.getRun(runId)?.status, "detached");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "state transition: completed -> reattachRun is rejected as INVALID_STATE",
  withTempCwd(async (cwd) => {
    const agentObj = fakeAgent();
    const runMock = test.mock.method(agentObj, "run");
    const manager = new WorkflowManager({ cwd, agent: agentObj });
    const { promise } = manager.startInBackground(oneAgentScript);
    await promise;

    const runs = manager.listRuns();
    const runId = runs[0]?.runId;
    assert.ok(runId);
    assert.equal(runs[0].status, "completed");
    assert.equal(runMock.mock.callCount(), 1, "agent.run should have been called once");

    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");
  }),
);

test(
  "state transition: running -> detach -> detach (second detach rejected)",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    assert.equal(manager.getRun(runId)?.status, "detached");

    assertRejected(manager.control("detach", runId), "INVALID_STATE");
    assert.equal(manager.getRun(runId)?.status, "detached", "status should remain paused");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);


// ─── Concurrency / race tests ──────────────────────────────────────────────────

test(
  "double resume on a persisted paused run is rejected the second time",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise: origPromise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause while running so we can resume
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    assert.equal(manager.getRun(runId)?.status, "detached");

    // First resume should succeed
    assertAccepted(await manager.reattachRun(runId), "first resume should succeed",
      { action: "reattach", runId, state: "running" });

    // The resumed run is now running; a second rebuild is a state rejection.
    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");

    da.resolve("done");
    await origPromise.catch(() => {});
  }),
);

test(
  "concurrent lifecycle requests leave one stopped state with progress intact",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Call pause and stop without awaiting — synchronous in the event loop
    manager.control("detach", runId);
    manager.control("stop", runId);

    assert.equal(manager.getRun(runId)?.status, "detached");

    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "agent error during resume sets run to failed status",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise: origPromise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause while the deferred agent is in-flight
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    assert.equal(manager.getRun(runId)?.status, "detached");
    da.resolve("old runner settled");
    await origPromise.catch(() => {});

    // Mock an exhausted call during reattach. The rejection propagates to the manager.
    test.mock.method(da.runner, "run", async (_prompt: string) => {
      throw new WorkflowError("fatal agent error", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
    });

    try {
      // Resume — executeRun calls runWorkflow which calls the mocked runner
      assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
        "resume should schedule the run", { action: "rerun", runId, state: "running" });

      // Wait for the background executed run to process the agent error
      await new Promise((r) => setTimeout(r, 2500));

      const finalRun = manager.getRun(runId);
      assert.equal(finalRun?.status, "failed", "resumed run should transition to failed when agent errors");
      assert.ok(finalRun?.error instanceof WorkflowError, "error should be a WorkflowError");
      assert.equal(
        (finalRun?.error as WorkflowError).code,
        WorkflowErrorCode.AGENT_EXECUTION_ERROR,
        "error code should be AGENT_EXECUTION_ERROR",
      );
    } finally {
      // Resolve the original deferred promise so the first executeRun settles
      da.runner.run = async (_prompt: string) => "done";
      da.resolve("done");
      await origPromise.catch(() => {});
    }
  }),
);

test(
  "two concurrent background runs are both tracked immediately in listRuns",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const r1 = manager.startInBackground(oneAgentScript);
    const r2 = manager.startInBackground(oneAgentScript);

    // Both runs should be immediately visible in listRuns
    const runs = manager.listRuns();
    assert.equal(runs.length, 2, "both runs should appear in listRuns immediately after startInBackground");

    // Both should be in running status
    assert.equal(manager.getRun(r1.runId)?.status, "running");
    assert.equal(manager.getRun(r2.runId)?.status, "running");

    // Run IDs must be unique
    assert.notEqual(r1.runId, r2.runId);

    da.resolve("done");
    await Promise.allSettled([r1.promise, r2.promise]);
  }),
);


// ─── Failed state transition tests ─────────────────────────────────────────────

test("failed runs cannot be detached or stopped as if still live", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { ...fakeAgent(), run: async () => {
    throw new WorkflowError("fatal agent error", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
  } } });
  manager.on("error", () => {});
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await assert.rejects(promise, { code: WorkflowErrorCode.AGENT_EXECUTION_ERROR });
  assert.equal(manager.getRun(runId)?.status, "failed");
  assert.deepEqual(manager.control("detach", runId), { kind: "rejected", reason: "NOT_LOCAL" });
  assert.deepEqual(manager.control("stop", runId), { kind: "rejected", reason: "INVALID_STATE" });
  assert.equal(manager.getPersistence().loadCommitted(runId)?.status, "failed");
}));

test(
  "confirmed rerun restarts a failed run",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});

    const { runId, promise: origPromise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));

    // Pause the running run
    assertAccepted(manager.control("detach", runId), "pause should succeed", { action: "detach", runId });
    assert.equal(manager.getRun(runId)?.status, "detached");
    da.resolve("old runner settled");
    await origPromise.catch(() => {});

    // Make the run fail before testing the manager transition.
    test.mock.method(da.runner, "run", async (_prompt: string) => {
      throw new WorkflowError("fatal agent error", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent" });
    });

    try {
      // Resume — the run will fail
      assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
        "resume should schedule the run");
      await new Promise((r) => setTimeout(r, 2500));

      // Verify the run is now in failed state
      const failedRun = manager.getRun(runId);
      assert.equal(failedRun?.status, "failed", "run should be in failed state");
      assert.ok(failedRun?.error instanceof WorkflowError, "error should be a WorkflowError");
    } finally {
      // Restore the runner so the resumed run's agent call succeeds
      da.runner.run = async (_prompt: string) => "done";
      da.resolve("done");
      await origPromise.catch(() => {});
    }

    // Resume the failed run — a failed run is a valid rerun target.
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "resume should be accepted for a failed run", { action: "rerun", runId, state: "running" });
    assert.equal(manager.getRun(runId)?.status, "running", "resumed failed run should transition to running");

    // Wait for the resumed run to complete successfully
    await new Promise((r) => setTimeout(r, 2500));

    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.status, "completed", "resumed failed run should complete successfully after restore");
  }),
);
