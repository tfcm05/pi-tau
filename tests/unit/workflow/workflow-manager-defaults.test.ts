import assert from "node:assert/strict";
import test from "node:test";
import type { AgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import type { WorkflowEventName } from "../../../src/workflow/events.js";
import { hangUntilAborted } from "../../helpers/run.js";
import {
  assertAccepted, assertRejected,
  burstAgentScript, deferredAgent, delayedAgent, fakeAgent, firstThenHangAgent, journaled,
  oneAgentScript, seedUnstartedRun, twoAgentScript, waitUntil, withTempCwd,
} from "../../helpers/manager-fixtures.js";

test(
  "runSync registers the run so /workflows (listRuns) can see it",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({ input: 100, output: 40, total: 140 }) });
    const events: WorkflowEventName[] = [];
    // 清单取自唯一词汇表：这里过去写的是 `string[]`，于是把事件名写错也编译通过。
    for (const ev of ["agentStart", "agentEnd", "phase", "complete"] as const) {
      manager.on(ev, () => events.push(ev));
    }
    let progressCalls = 0;
    const result = await manager.runSync(oneAgentScript, undefined, {
      onProgress: () => {
        progressCalls++;
      },
    });

    assert.equal(result.agentCount, 1);
    assert.ok(progressCalls > 0, "onProgress should fire while the run executes");
    assert.ok(events.includes("agentStart") && events.includes("complete"), "manager emits live events");

    const runs = manager.listRuns();
    assert.equal(runs.length, 1, "the sync run is persisted and listable");
    assert.equal(runs[0].workflowName, "tracked_demo");
    assert.equal(runs[0].status, "completed");
    assert.equal(runs[0].tokenUsage?.total, 140, "token usage is persisted for cold reads");
  }),
);

test(
  "manager defaultAgentTimeoutMs applies when run options omit agentTimeoutMs",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: delayedAgent(25), defaultAgentTimeoutMs: 5 });

    await assert.rejects(manager.runSync(oneAgentScript), { code: WorkflowErrorCode.AGENT_TIMEOUT });
    const agent = manager.listRuns()[0]?.agents[0];
    assert.equal(agent?.status, "error");
    assert.match(agent?.error ?? "", /timed out after 5ms/);
    assert.match(agent?.error ?? "", /raise or omit timeoutMs\/agentTimeoutMs/);
  }),
);

test(
  "run option agentTimeoutMs overrides manager defaultAgentTimeoutMs",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: delayedAgent(25), defaultAgentTimeoutMs: 5 });

    const result = await manager.runSync(oneAgentScript, undefined, { agentTimeoutMs: null });

    assert.equal((result.result as { a: unknown }).a, "slow");
    const agent = manager.listRuns()[0]?.agents[0];
    assert.equal(agent?.status, "done");
  }),
);

test(
  "reconfigureAfterReload refreshes defaults without replacing the live manager",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: delayedAgent(25), defaultAgentTimeoutMs: 5 });

    manager.reconfigureAfterReload({ defaultAgentTimeoutMs: 100 });
    const result = await manager.runSync(oneAgentScript);

    assert.equal((result.result as { a: unknown }).a, "slow");
    assert.equal(manager.listRuns()[0]?.agents[0]?.status, "done");
  }),
);

test(
  "an agent timeout aborts the subagent so its session can be released",
  withTempCwd(async (cwd) => {
    // A subagent whose run() never resolves on its own — only an abort ends it.
    // Before the fix, a timeout rejected the race but left this running in the
    // background with its session (and full messages) retained.
    let sawAbort = false;
    const hangingUntilAborted = {
      async run(_prompt: string, options?: { signal?: AbortSignal }) {
        return new Promise((_resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            sawAbort = true;
            reject(new Error("aborted"));
            return;
          }
          signal?.addEventListener(
            "abort",
            () => {
              sawAbort = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    };
    const manager = new WorkflowManager({ cwd, agent: hangingUntilAborted, defaultAgentTimeoutMs: 20 });

    await assert.rejects(manager.runSync(oneAgentScript), { code: WorkflowErrorCode.AGENT_TIMEOUT });
    const agent = manager.listRuns()[0]?.agents[0];
    assert.equal(agent?.status, "error");
    assert.match(agent?.error ?? "", /timed out/);
    // The key property: the timeout aborted the subagent, so run()'s finally
    // disposes its session instead of leaking it while it streams on.
    assert.equal(sawAbort, true, "the timing-out subagent must receive an abort");
  }),
);

test(
  "manager defaultTokenBudget applies when run options omit tokenBudget",
  withTempCwd(async (cwd) => {
    // Each agent reports 100 tokens against a default budget of 50: the first
    // agent completes (budget checked before start), the second throws.
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({ total: 100 }), defaultTokenBudget: 50 });
    // Deliberately NO "error" listener: an unlistened EventEmitter "error" emit
    // throws, which used to abort the catch block mid-way — surfacing as
    // ERR_UNHANDLED_ERROR instead of the real error and leaking the run lease.
    await assert.rejects(manager.runSync(twoAgentScript), (err: unknown) => {
      assert.ok(err instanceof WorkflowError, `expected WorkflowError, got ${(err as Error)?.constructor?.name}`);
      assert.equal(err.code, WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED);
      return true;
    });
    // The failure was persisted and the lease released (a fresh save succeeds).
    const run = manager.listRuns()[0];
    assert.equal(run?.status, "failed");
  }),
);

test(
  "run option tokenBudget overrides manager defaultTokenBudget",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({ total: 100 }), defaultTokenBudget: 50 });
    // Explicit null = "no budget" beats the configured default.
    const result = await manager.runSync(twoAgentScript, undefined, { tokenBudget: null });
    assert.equal(result.agentCount, 2);
  }),
);

test(
  "resume re-resolves the run's toolset tag and keeps its start-time tokenBudget",
  withTempCwd(async (cwd) => {
    // Agent where 'first' completes (journaling it) and 'second' hangs on its
    // first attempt — so the run can be paused mid-'second' and resumed, at
    // which point attempt 2 resolves immediately.
    let secondAttempts = 0;
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 100, cost: 0 });
        if (prompt === "second" && ++secondAttempts === 1) return hangUntilAborted(options);
        return "ok";
      },
    };
    let toolsetResolutions = 0;
    const manager = new WorkflowManager({
      cwd,
      agent,
      defaultTokenBudget: 50,
      toolsets: {
        webby: () => {
          toolsetResolutions++;
          return [];
        },
      },
    });

    // Explicit no-budget + a named toolset. (With the 100-token usage above, the
    // 50-token default would exhaust this two-agent run — so mere completion
    // already proves the explicit null won.)
    const { runId, promise } = manager.startInBackground(twoAgentScript, undefined, {
      tokenBudget: null,
      toolset: "webby",
    });
    promise.catch(() => {}); // pause aborts the in-flight execution — expected
    // Wait until 'second' is in flight, then pause the run.
    for (let i = 0; i < 200 && secondAttempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(secondAttempts, 1, "'second' should be in flight before pausing");
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });
    assert.equal(toolsetResolutions, 1, "toolset resolves for the initial execution");

    const persisted = manager.getPersistence().load(runId);
    assert.equal(persisted?.status, "detached");
    assert.equal(persisted?.tokenBudget, null, "explicit null budget persists (not the 50 default)");
    assert.equal(persisted?.toolset, "webby", "toolset tag persists with the run");

    // Resume: the run must keep its start-time context — no budget (not the
    // manager's current default) and the same re-resolved toolset.
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted", { action: "rerun", runId, state: "running" });
    // resume() executes detached — poll until the run leaves "running".
    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(toolsetResolutions, 2, "resume re-resolves the toolset tag");
    const resumed = manager.getPersistence().load(runId);
    assert.equal(resumed?.status, "completed", "resume completes without TOKEN_BUDGET_EXHAUSTED");
    assert.equal(resumed?.tokenBudget, null, "resume keeps the start-time budget, not the current default");
    assert.equal(resumed?.toolset, "webby");
  }),
);

test(
  "resume with a higher maxAgents raises the persisted ceiling and finishes the journaled suffix",
  withTempCwd(async (cwd) => {
    // Sequential workers fill the cap; synthesis needs one more slot. Without an
    // explicit raise, resume keeps maxAgents: 2 and fails again; with raise, the
    // two workers replay from the journal and only synthesis runs live.
    const livePrompts: string[] = [];
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        livePrompts.push(prompt);
        options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1, cost: 0 });
        return `${prompt}-ok`;
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});
    const script = `export const meta = { name: 'raise_cap', description: 'raise maxAgents on resume' }
const a = await agent('worker-a', { label: 'a' })
const b = await agent('worker-b', { label: 'b' })
const synthesis = await agent('synthesis', { label: 'synthesis' })
return { a, b, synthesis }`;

    const first = await manager.runSync(script, undefined, { maxAgents: 2 }).catch((err: unknown) => err);
    assert.ok(first instanceof WorkflowError);
    assert.equal(first.code, WorkflowErrorCode.AGENT_LIMIT_EXCEEDED);
    const runId = manager.listRuns().find((r) => r.workflowName === "raise_cap")?.runId;
    assert.ok(runId, "failed run should still be listed");
    assert.match(
      first.message,
      new RegExp(`reattachFromRunId="${runId}".*same script.*maxAgents: N \\(N>2\\)`),
      "AGENT_LIMIT text must include the concrete resume recipe",
    );
    const failed = manager.getPersistence().load(runId);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.maxAgents, 2);
    assert.ok(journaled(manager, runId).length >= 2, "workers should be journaled before the cap error");
    const liveBeforeResume = livePrompts.length;
    assert.equal(liveBeforeResume, 2, "only the two workers should have run live");

    assertAccepted(await manager.reattachRun(runId, { maxAgents: 3 }), "raised ceiling resume should be accepted");
    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const done = manager.getPersistence().load(runId);
    assert.equal(done?.status, "completed", "raised ceiling must let synthesis finish");
    assert.equal(done?.maxAgents, 3, "raised maxAgents must persist for later resumes");
    assert.deepEqual(
      livePrompts.slice(liveBeforeResume),
      ["synthesis"],
      "workers must replay from journal; only synthesis runs live",
    );

    // Omit override → keep raised cap; a lower request must not shrink it.
    const again = manager.getPersistence().load(runId);
    assert.equal(again?.maxAgents, 3);
    // Build a fresh failed-at-cap run to assert a non-raise is refused.
    livePrompts.length = 0;
    const secondManager = new WorkflowManager({ cwd, agent });
    secondManager.on("error", () => {});
    await secondManager.runSync(script, undefined, { maxAgents: 2 }).catch(() => {});
    const runId2 = secondManager.listRuns().find((r) => r.workflowName === "raise_cap")?.runId;
    assert.ok(runId2);
    assertRejected(await secondManager.reattachRun(runId2, { maxAgents: 1 }), "BUDGET_REJECTED");
    const notLowered = secondManager.getPersistence().load(runId2);
    assert.equal(notLowered?.maxAgents, 2, "resume must never lower the persisted ceiling");
    assert.equal(notLowered?.status, "failed", "non-raise resume is refused; run stays failed at the old cap");

    // prior === undefined: effective prior is MAX_AGENTS_PER_RUN. Resume with 50
    // must refuse rather than pin a lower ceiling onto a never-set run.
    const uncapped = new WorkflowManager({ cwd, agent });
    uncapped.on("error", () => {});
    const uncappedId = "uncapped-max-agents";
    uncapped.getPersistence().save({
      runId: uncappedId,
      workflowName: "raise_cap",
      script,
      args: undefined,
      status: "failed",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    assertRejected(await uncapped.reattachRun(uncappedId, { maxAgents: 50 }), "BUDGET_REJECTED");
    assert.equal(
      uncapped.getPersistence().load(uncappedId)?.maxAgents,
      undefined,
      "resume must not pin 50 over an implicit 1000 default",
    );
  }),
);

test(
  "resume re-resolves the run's maxAgents/agentTimeoutMs and keeps its start-time values",
  withTempCwd(async (cwd) => {
    // 'a' hangs on its first invocation (pause point), then on its second
    // invocation (post-resume) resolves slower than the run's OWN frozen
    // agentTimeoutMs (500ms) but well under the manager's defaultAgentTimeoutMs
    // (5000ms) — it only times out if agentTimeoutMs survived resume.
    let aAttempts = 0;
    const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "a") {
          aAttempts++;
          if (aAttempts === 1) return hangUntilAborted(options); // hang until paused
          await new Promise((resolve) => setTimeout(resolve, 800));
          options?.onUsage?.(zeroUsage);
          return "a-result";
        }
        options?.onUsage?.(zeroUsage);
        return `${prompt}-result`;
      },
    };
    const manager = new WorkflowManager({ cwd, agent, defaultAgentTimeoutMs: 5000 });
    manager.on("error", () => {});

    // Three agents fanned out via parallel() with maxAgents: 3 so the cap is
    // fully consumed by the fan-out itself (each reserves a slot atomically,
    // in call order, before any of them actually run) — a 4th call ('after')
    // then only succeeds if the cap has silently reverted to the ~1000 default.
    const script = `export const meta = { name: 'cap_demo', description: 'agent cap across resume' }
const xs = await parallelSettled(['a','b','c'].map((label) => () => agent(label, { label })))
const after = await agent('after', { label: 'after' })
return { xs, after }`;

    const { runId, promise } = manager.startInBackground(script, undefined, { maxAgents: 3, agentTimeoutMs: 500 });
    promise.catch(() => {});
    // Observe the intended pause point rather than assuming sibling work finished after a timer tick.
    await waitUntil("'a' in flight and both siblings committed", () => aAttempts >= 1 && journaled(manager, runId).length >= 2);
    assert.equal(aAttempts, 1, "'a' should be in flight before pausing");
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });

    const paused = manager.getPersistence().load(runId);
    assert.equal(paused?.status, "detached");
    assert.equal(paused?.maxAgents, 3, "maxAgents persists with the run");
    assert.equal(paused?.agentTimeoutMs, 500, "agentTimeoutMs persists with the run");
    assert.ok(journaled(manager, runId).length >= 2, "'b' and 'c' should be journaled before pause");

    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted");
    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const resumed = manager.getPersistence().load(runId);
    // 播种后盘上有**两行** 'a'：被暂停杀掉的那次尝试作为历史留下（结算为
    // skipped），带超时错误的是本次执行那一行。取最后一行——即本次执行。
    const aRows = resumed?.agents.filter((ag) => ag.label === "a") ?? [];
    assert.equal(aRows.length, 2, "the killed attempt stays as history next to its live retry");
    assert.equal(aRows[0]?.status, "skipped", "the pre-pause row settles as interrupted history");
    assert.match(
      aRows[1]?.error ?? "",
      /timed out after 500ms/,
      "agentTimeoutMs must survive resume, not reset to the manager default",
    );
    // The resumed run must still enforce maxAgents: 3 — the 4th call ('after',
    // after a/b/c already reserved a slot each in the fan-out) must throw
    // AGENT_LIMIT_EXCEEDED, failing the run, not silently pass under a
    // reverted-to-default cap of ~1000.
    assert.equal(resumed?.status, "failed", "maxAgents must survive resume, not reset to the 1000 default");
    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.error?.code, WorkflowErrorCode.AGENT_LIMIT_EXCEEDED);
  }),
);

test(
  "resuming a legacy persisted run (no agentTimeoutMs field) falls back to the manager's CURRENT default, not null",
  withTempCwd(async (cwd) => {
    // A run persisted before this fix existed never had an agentTimeoutMs
    // field at all — and its only real timeout, both at its original start
    // AND under pre-fix resume(), was always the manager's default (pre-fix
    // resume never threaded agentTimeoutMs through, so it fell straight to
    // this.defaultAgentTimeoutMs via executeRun's fallback chain). Falling
    // back to null here would silently grant such a run an unbounded timeout
    // it never had. Use a slow agent so only a real 20ms enforcement times it
    // out — an unbounded (null) fallback would let it complete instead.
    const manager = new WorkflowManager({ cwd, agent: delayedAgent(60), defaultAgentTimeoutMs: 20 });
    const pers = manager.getPersistence();
    const runId = "legacy-no-agent-timeout-1";
    seedUnstartedRun(pers, {
      runId,
      workflowName: "legacy",
      script: oneAgentScript,
      args: undefined,
      status: "detached",
      phases: [],
      agents: [],
      logs: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      // Deliberately no maxAgents/agentTimeoutMs/concurrency/agentRetries —
      // simulates a run persisted by pre-A1 code.
    });

    assertAccepted(await manager.reattachRun(runId), "legacy run should reattach", { action: "reattach", runId });
    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const persisted = manager.getPersistence().load(runId);
    assert.equal(
      persisted?.agentTimeoutMs,
      20,
      "resume must apply the manager's current defaultAgentTimeoutMs for a legacy run, not leave it unbounded",
    );
    const agent = persisted?.agents.find((a) => a.label === "a");
    assert.match(agent?.error ?? "", /timed out after 20ms/, "the legacy run's agent must actually time out at 20ms");
  }),
);

test(
  "resume seeds the token-spend counter from the persisted total, so the budget holds cumulatively",
  withTempCwd(async (cwd) => {
    // 'first' completes normally (spends 100). 'second' hangs on its first
    // attempt (pause point), then on its second attempt (post-resume) spends
    // 60 more — 100 + 60 = 160, over the 150 budget, but neither half alone
    // would trip it. 'third' only runs if the budget wrongly reset to 0 at
    // resume; it must instead be blocked before it even starts.
    let secondAttempts = 0;
    const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "first") {
          options?.onUsage?.({ ...zeroUsage, total: 100 });
          return "first-result";
        }
        if (prompt === "second") {
          if (++secondAttempts === 1) return hangUntilAborted(options); // hang until paused
          options?.onUsage?.({ ...zeroUsage, total: 60 });
          return "second-result";
        }
        options?.onUsage?.({ ...zeroUsage, total: 1 });
        return "third-result";
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});

    const script = `export const meta = { name: 'seed_demo', description: 'three sequential agents' }
const a = await agent('first', { label: 'first' })
const b = await agent('second', { label: 'second' })
const c = await agent('third', { label: 'third' })
return { a, b, c }`;

    const { runId, promise } = manager.startInBackground(script, undefined, { tokenBudget: 150 });
    promise.catch(() => {});
    for (let i = 0; i < 200 && secondAttempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(secondAttempts, 1, "'second' should be in flight before pausing");
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });

    const paused = manager.getPersistence().load(runId);
    assert.equal(paused?.status, "detached");
    assert.equal(paused?.tokenUsage?.total, 100, "pre-pause spend (agent 1) is persisted, not lost mid-run");

    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 1 } }, async () => true),
      "confirmed rerun should be accepted");
    for (let i = 0; i < 200 && manager.getRun(runId)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const resumed = manager.getPersistence().load(runId);
    // The cumulative spend (100 + 60 = 160) must be reflected...
    assert.equal(resumed?.tokenUsage?.total, 160, "final tokenUsage reflects both the pre-pause and post-resume spend");
    // ...and must have tripped the budget once the SUM exceeded it — the run
    // fails with TOKEN_BUDGET_EXHAUSTED on 'third', not a reset-to-zero pass.
    assert.equal(resumed?.status, "failed", "the tokenBudget must hold cumulatively across resume");
    const finalRun = manager.getRun(runId);
    assert.equal(finalRun?.error?.code, WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED);
  }),
);

test(
  "failed attempt spend survives a confirmed rerun and subsequent pause",
  withTempCwd(async (cwd) => {
    // Failed work (40 tokens) and explicitly authorized replacement work (25) both count.
    let aAttempts = 0;
    const agent = {
      async run(prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
        if (prompt === "a") {
          aAttempts++;
          if (aAttempts === 1) {
            options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 40, cost: 0 });
            return ""; // Empty output does not authorize repeating the call.
          }
          options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 25, cost: 0 });
          return "a-result";
        }
        return hangUntilAborted(options); // 'b' hangs until paused
      },
    };
    const manager = new WorkflowManager({ cwd, agent });
    manager.on("error", () => {});

    const script = `export const meta = { name: 'retry_spend_demo', description: 'retry spend' }
const a = await agent('a', { label: 'a' })
const b = await agent('b', { label: 'b' })
return { a, b }`;

    const { runId, promise } = manager.startInBackground(script, undefined, { agentRetries: 1 });
    await assert.rejects(promise, { code: WorkflowErrorCode.AGENT_EMPTY_OUTPUT });
    assert.equal(aAttempts, 1);
    assert.equal(manager.getPersistence().loadCommitted(runId)?.tokenUsage?.total, 40);
    assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
      "confirmed rerun should be accepted");
    await waitUntil("replacement entered b", () => manager.getRun(runId)?.snapshot.agents.some((row) => row.label === "b" && row.status === "running") ?? false);
    assertAccepted(manager.control("detach", runId), "detach should be accepted", { action: "detach", runId });

    const paused = manager.getPersistence().load(runId);
    assert.equal(paused?.status, "detached");
    assert.equal(
      paused?.tokenUsage?.total,
      65,
      "the persisted total must include the failed-then-retried attempt's 40 tokens, not just the final attempt's 25",
    );
  }),
);

test(
  "exec concurrency is honored and retry budget does not authorize repeat dispatch",
  withTempCwd(async (cwd) => {
    let active = 0;
    let maxActive = 0;
    const callsByPrompt = new Map<string, number>();
    const manager = new WorkflowManager({
      cwd,
      concurrency: 8,
      defaultAgentRetries: 0,
      agent: {
        async run(prompt: string) {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
          const calls = (callsByPrompt.get(prompt) ?? 0) + 1;
          callsByPrompt.set(prompt, calls);
          return calls === 1 ? "" : `ok:${prompt}`;
        },
      },
    });
    const script = `export const meta = { name: 'forwarding', description: 'manager controls' }
const xs = await parallelSettled(['a','b'].map((p) => () => agent(p, { label: p })))
return xs`;

    const result = await manager.runSync(script, undefined, { concurrency: 1, agentRetries: 1 });

    assert.deepEqual((result.result as Array<{ error?: { code?: string } }>).map((row) => row.error?.code), ["AGENT_EMPTY_OUTPUT", "AGENT_EMPTY_OUTPUT"]);
    assert.equal(maxActive, 1, "exec concurrency should override the manager default");
    assert.deepEqual([...callsByPrompt.values()], [1, 1]);
  }),
);

test(
  "manager defaultAgentRetries does not establish that a started call is safe to repeat",
  withTempCwd(async (cwd) => {
    let calls = 0;
    const manager = new WorkflowManager({
      cwd,
      defaultAgentRetries: 1,
      agent: {
        async run() {
          calls++;
          return calls === 1 ? "" : "ok";
        },
      },
    });

    await assert.rejects(manager.runSync(oneAgentScript), { code: WorkflowErrorCode.AGENT_EMPTY_OUTPUT });
    assert.equal(calls, 1);
  }),
);

test(
  "runSync persists the run immediately (visible while still running)",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    let listedWhileRunning = 0;
    manager.on("agentStart", () => {
      listedWhileRunning = manager.listRuns().filter((r) => r.status === "running").length;
    });
    await manager.runSync(oneAgentScript);
    assert.equal(listedWhileRunning, 1, "the run shows as running in listRuns mid-flight");
  }),
);

test(
  "each agent's model is recorded for /workflows: explicit opts.model, else the main model",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent(), mainModel: "anthropic/claude-opus-4-8" });
    const script = `export const meta = { name: 'model_demo', description: 'per-agent models' }
const a = await agent('explore', { label: 'scan', model: 'openai/gpt-5-mini' })
const b = await agent('reason', { label: 'judge' })
return { a, b }`;
    await manager.runSync(script);

    const run = manager.listRuns().find((r) => r.workflowName === "model_demo");
    const byLabel = Object.fromEntries((run?.agents ?? []).map((a) => [a.label, a.model]));
    assert.equal(byLabel.scan, "openai/gpt-5-mini", "explicit per-agent model is recorded");
    assert.equal(byLabel.judge, "anthropic/claude-opus-4-8", "default agent shows the main model");
  }),
);

test(
  "runSync persists exhausted agent failure details for /workflows",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run() {
          throw new Error("agent exploded");
        },
      },
    });

    await assert.rejects(manager.runSync(oneAgentScript), { code: WorkflowErrorCode.AGENT_EXECUTION_ERROR });

    const run = manager.listRuns().find((r) => r.workflowName === "tracked_demo");
    const agent = run?.agents[0];
    assert.equal(agent?.status, "error");
    assert.equal(agent?.error, "agent exploded");
    assert.equal(agent?.errorCode, WorkflowErrorCode.AGENT_EXECUTION_ERROR);
    assert.equal(agent?.retryable, true); // 分类仍然保留，不代表剩余尝试。
  }),
);

test(
  "runSync keeps ephemeral subagent history in memory without duplicating it on disk",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(_prompt: string, options: { onHistory?: (history: unknown[]) => void }) {
          options.onHistory?.([{ role: "assistant", kind: "text", text: "inspecting files" }]);
          return "ok";
        },
      },
    });

    await manager.runSync(oneAgentScript);

    const run = manager.listRuns().find((r) => r.workflowName === "tracked_demo");
    assert.equal(run?.agents[0]?.history, undefined);
    const agent = run ? manager.getSnapshot(run.runId)?.agents[0] : undefined;
    assert.equal(agent?.history?.length, 1);
    assert.equal(agent?.history?.[0]?.text, "inspecting files");
  }),
);

test(
  "runSync retains the full agent result for live and persisted detail views",
  withTempCwd(async (cwd) => {
    const expected = { summary: "complete", findings: [{ path: "src/a.ts", line: 42 }] };
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({}, expected) });

    const result = await manager.runSync(oneAgentScript);
    assert.ok(result.runId, "runSync 必须返回 runId");
    const live = manager.getRun(result.runId)?.snapshot.agents[0];
    const persistedRun = manager.listRuns().find((run) => run.runId === result.runId);
    const persisted = persistedRun?.agents[0];

    assert.deepEqual(live?.result, expected);
    assert.deepEqual(persisted?.result, expected);
    // resultPreview 字段已在「移除 resultPreview」那次有意移除（预览改由渲染期从 result 现算，
    // 见 src/workflow/ui/display/render.ts 的 preview(agent.result)），管理器层不再有此断言对象。
    assert.notEqual(live?.result, undefined, "detail 视图与预览都从这一份 result 取数");
  }),
);

test(
  "cold persisted resumable runs keep full agent results for cold reads",
  withTempCwd(async (cwd) => {
    const expected = {
      summary: "x".repeat(100),
      durableMarker: "FULL_RESULT_FROM_JOURNAL",
    };
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string) {
          if (prompt === "first") return expected;
          throw new WorkflowError("quota reached", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, {
            limitKind: "quota-exhausted",
          });
        },
      } as never,
    });
    const script = `export const meta = { name: 'cold_result', description: 'cold result test' }
phase('Work')
await agent('first', { label: 'first' })
await agent('second', { label: 'second' })`;

    const { runId, promise } = manager.startInBackground(script);
    await promise.catch(() => {});

    const persisted = manager.listRuns().find((run) => run.runId === runId);
    assert.equal(persisted?.status, "detached");
    // 每个 agent 的完整 result 无条件落盘（journal 只住侧文件，两处不必二选一）。
    assert.deepEqual(persisted?.agents[0]?.result, expected, "primary file keeps the full agent result");
    // 守「resultPreview 字段不得回流」这个仍然成立的不变量。
    assert.doesNotMatch(JSON.stringify(persisted ?? {}), /"resultPreview"/);
    assert.deepEqual(journaled(manager, runId).find((entry) => entry.index === 0)?.result, expected);

    // 全新 manager 没有实时快照，冷读必须从持久化状态重建（agents[].result 已无条件落盘）。
    const freshManager = new WorkflowManager({ cwd });
    assert.equal(freshManager.getRun(runId), undefined);
    const cold = freshManager.getRunRecord(runId);
    assert.deepEqual(cold?.agents.find((agent) => agent.label === "first")?.result, expected);
    assert.match(JSON.stringify(cold).slice(0, 4000), /FULL_RESULT_FROM_JOURNAL/);
  }),
);

test(
  "startInBackground returns immediately with runId and promise",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    assert.ok(runId, "should generate a run id");
    assert.ok(promise instanceof Promise, "should return a promise");
    const runs = manager.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].runId, runId);
    assert.equal(runs[0].status, "running");
    await promise;
  }),
);

test(
  "startInBackground result resolves on completion",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent({ total: 50 }) });
    const { promise } = manager.startInBackground(oneAgentScript);
    const result = await promise;
    assert.equal(result.agentCount, 1);
    assert.equal(result.meta.name, "tracked_demo");
  }),
);

test(
  "stop ends a running workflow and retains manual recovery",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    // Suppress the expected unhandled rejection from the aborted run
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    // Wait a tick for the run to start processing
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(manager.control("stop", runId), "stop should succeed", { action: "stop", runId, state: "detached" });
    const run = manager.getRun(runId);
    assert.equal(run?.status, "detached", "stopped run retains progress");
    // Clean up: resolve the deferred agent and catch the expected rejection
    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "stop is rejected for a nonexistent run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    assertRejected(manager.control("stop", "nonexistent"), "NOT_FOUND");
  }),
);

test(
  "pause pauses a running workflow",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(manager.control("detach", runId), "detach should succeed", { action: "detach", runId, state: "detached" });
    const run = manager.getRun(runId);
    assert.equal(run?.status, "detached", "run should be paused");
    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "detach is rejected for a nonexistent run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    assertRejected(manager.control("detach", "nonexistent"), "NOT_FOUND");
  }),
);

test(
  "getRun returns undefined for unknown run id",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const run = manager.getRun("no-such-run");
    assert.equal(run, undefined);
  }),
);

test(
  "getSnapshot returns null for unknown run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const snap = manager.getSnapshot("unknown");
    assert.equal(snap, null);
  }),
);

test(
  "control delete removes the run from memory and persistence",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId } = manager.startInBackground(oneAgentScript);
    // Wait for completion first (fast agent)
    await new Promise((r) => setTimeout(r, 2500));
    assertAccepted(manager.control("delete", runId), "delete should succeed", { action: "delete", runId, state: "deleted" });
    assert.equal(manager.getRun(runId), undefined);
  }),
);

test(
  "delete is rejected for a nonexistent run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    assertRejected(manager.control("delete", "nonexistent"), "NOT_FOUND");
  }),
);

test(
  "setModelRegistry stores the registry and forwards it to subagent runs",
  withTempCwd(async (cwd) => {
    const fakeRegistry = {
      getAvailable: () => [{ provider: "mock", id: "m" }],
      find: () => undefined,
      getAll: () => [],
    } as any;
    const rec = new (class {
      calls: Array<{ options: any }> = [];
      async run(_prompt: string, options: any) {
        this.calls.push({ options });
        options.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 });
        return "ok";
      }
    })();
    const manager = new WorkflowManager({ cwd, agent: rec });
    manager.setModelRegistry(fakeRegistry);
    await manager.runSync(oneAgentScript);
    assert.equal(rec.calls.length, 1);
    assert.equal(rec.calls[0].options.modelRegistry, fakeRegistry);
  }),
);

test(
  "setMainModel sets the main model used for default agents",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    manager.setMainModel("anthropic/claude-sonnet-4");
    const script = `export const meta = { name: 'mm_test', description: 'main model test' }
const a = await agent('test', { label: 'a' })
return { a }`;
    await manager.runSync(script);
    const run = manager.listRuns().find((r) => r.workflowName === "mm_test");
    assert.ok(run, "run should exist");
    const agentSnap = run?.agents.find((ag) => ag.label === "a");
    assert.equal(agentSnap?.model, "anthropic/claude-sonnet-4", "untagged agents display the session mainModel");
  }),
);

test(
  "setMainModel after a prior run reaches subsequent untagged agents (mid-session /model)",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const script = `export const meta = { name: 'mm_refresh', description: 'main model refresh' }
const a = await agent('test', { label: 'a' })
return { a }`;

    manager.setMainModel("start-prov/model-a");
    const firstResult = await manager.runSync(script);
    assert.ok(firstResult.runId, "firstResult.runId");
    const first = manager.getPersistence().load(firstResult.runId);
    assert.equal(first?.agents.find((ag) => ag.label === "a")?.model, "start-prov/model-a");

    manager.setMainModel("live-prov/model-b");
    const secondResult = await manager.runSync(script);
    assert.ok(secondResult.runId, "secondResult.runId");
    const second = manager.getPersistence().load(secondResult.runId);
    assert.notEqual(firstResult.runId, secondResult.runId);
    assert.equal(
      second?.agents.find((ag) => ag.label === "a")?.model,
      "live-prov/model-b",
      "a later setMainModel must win for new runs (model_select path)",
    );
  }),
);

test(
  "getPersistence returns the persistence layer",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    const p = manager.getPersistence();
    assert.ok(p, "p should be truthy");
    assert.equal(typeof p.save, "function");
    assert.equal(typeof p.list, "function");
  }),
);

test(
  "runSync emits manager events (agentStart -> agentEnd -> complete)",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const events: string[] = [];
    manager.on("agentStart", () => events.push("agentStart"));
    manager.on("agentEnd", () => events.push("agentEnd"));
    manager.on("complete", () => events.push("complete"));
    await manager.runSync(oneAgentScript);
    assert.deepEqual(events, ["agentStart", "agentEnd", "complete"]);
  }),
);

test(
  "reattachRun is rejected when the run is already running",
  withTempCwd(async (cwd) => {
    const da = deferredAgent();
    const manager = new WorkflowManager({ cwd, agent: da.runner });
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await new Promise((r) => setTimeout(r, 2500));
    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");
    da.resolve("done");
    await promise.catch(() => {});
  }),
);

test(
  "reattachRun is rejected when the run doesn't exist",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd });
    assertRejected(await manager.reattachRun("nonexistent"), "NOT_FOUND");
  }),
);

test(
  "manager emits complete event with runId",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    let capturedId = "";
    manager.on("complete", ({ runId }: { runId: string }) => {
      capturedId = runId;
    });
    await manager.runSync(oneAgentScript);
    assert.ok(capturedId, "should capture runId on complete");
  }),
);

test(
  "stop is rejected for a completed run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await promise; // wait for completion
    assertRejected(manager.control("stop", runId), "INVALID_STATE");
  }),
);

test(
  "detach is rejected for a completed run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { runId, promise } = manager.startInBackground(oneAgentScript);
    await promise; // wait for completion
    assertRejected(manager.control("detach", runId), "NOT_LOCAL");
  }),
);


// ─── persistRun: honest per-agent timestamps + throttled progress persists ────

test(
  "persisted per-agent timestamps are real, not fabricated from the run's startedAt/now",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: firstThenHangAgent() });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(twoAgentScript);

    // Wait until 'a' has finished and 'b' has started (and is hanging) so both
    // a terminal and a still-running agent coexist in the snapshot.
    await new Promise((resolve) => {
      manager.on("agentStart", (event) => {
        if ((event as { label?: string }).label === "b") resolve(undefined);
      });
    });

    // pause() forces a synchronous flush (see the "safety net" tests below), so
    // this reads the true current state without any arbitrary wait.
    manager.control("detach", runId);

    const persisted = manager.listRuns().find((r) => r.runId === runId);
    const agentA = persisted?.agents.find((a) => a.label === "a");
    const agentB = persisted?.agents.find((a) => a.label === "b");

    assert.equal(agentA?.status, "done");
    assert.ok(agentA?.startedAt, "finished agent has a real startedAt");
    assert.ok(agentA?.endedAt, "finished agent has a real endedAt");

    assert.equal(agentB?.status, "running");
    assert.ok(agentB?.startedAt, "running agent has a real startedAt too");
    assert.equal(agentB?.endedAt, undefined, "a still-running agent must NOT get a fabricated endedAt");

    assert.notEqual(
      agentA?.startedAt,
      agentB?.startedAt,
      "agents must not all share one fabricated run-start timestamp",
    );

    // firstThenHangAgent's 'second' call never resolves on its own (only pause()
    // marks the run as aborted in bookkeeping — the in-flight call has no timeout
    // to race against), so don't await it; just avoid an unhandled rejection.
    promise.catch(() => {});
  }),
);

test(
  "a burst of agent completions coalesces to a small, bounded number of disk writes",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent(), concurrency: 8 });
    const persistence = manager.getPersistence();
    const writes: string[] = [];
    const originalSave = persistence.save.bind(persistence);
    persistence.save = ((...args: Parameters<typeof persistence.save>) => {
      const [run] = args;
      writes.push(run.status !== "running" ? run.status : !run.boundaryPin ? "start"
        : writes.length === 1 ? "boundary" : "progress");
      return originalSave(...args);
    }) as typeof persistence.save;

    const result = await manager.runSync(burstAgentScript);
    assert.equal((result.result as unknown[]).length, 6);
    // Start, boundary pin and settlement are mandatory writes. Only progress is
    // coalesced: a slower disk can let the 400 ms timer fire before settlement.
    assert.deepEqual(writes.filter(w => w !== "progress"), ["start", "boundary", "completed"]);
    assert.ok(writes.filter(w => w === "progress").length <= 1, writes.join(", "));
  }),
);

test(
  "pause() flushes a pending throttled progress persist synchronously — no stale read",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: firstThenHangAgent() });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(twoAgentScript);

    // 'a' finishing schedules a throttled (trailing-edge) write via onAgentJournal
    // that would normally not hit disk for hundreds of ms.
    await new Promise((resolve) => {
      manager.on("agentStart", (event) => {
        if ((event as { label?: string }).label === "b") resolve(undefined);
      });
    });

    manager.control("detach", runId);

    // Read persisted state immediately — no sleep/setTimeout. If pause() didn't
    // flush the pending write first (and write the current, final state), this
    // would race a stale read or a delayed write clobbering the paused status.
    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "terminal status must be visible immediately, with no wait");
    const agentA = persisted?.agents.find((a) => a.label === "a");
    assert.equal(agentA?.status, "done", "the already-completed agent's state is flushed synchronously too");
    assert.ok(agentA?.endedAt, "flushed agent state carries its real endedAt, not stale/missing data");

    // 'second' never resolves on its own; don't await it, just avoid an unhandled rejection.
    promise.catch(() => {});
  }),
);

test(
  "stop() flushes a pending throttled progress persist synchronously — no stale read",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: firstThenHangAgent() });
    manager.on("error", () => {});
    const { runId, promise } = manager.startInBackground(twoAgentScript);

    await new Promise((resolve) => {
      manager.on("agentStart", (event) => {
        if ((event as { label?: string }).label === "b") resolve(undefined);
      });
    });

    manager.control("stop", runId);

    const persisted = manager.listRuns().find((r) => r.runId === runId);
    assert.equal(persisted?.status, "detached", "stopped status must be visible immediately, with no wait");
    assert.equal(persisted?.pauseReason, "manual_stop");
    const agentA = persisted?.agents.find((a) => a.label === "a");
    assert.equal(agentA?.status, "done");
    assert.ok(agentA?.endedAt, "flushed agent state carries its real endedAt, not stale/missing data");

    // 'second' never resolves on its own; don't await it, just avoid an unhandled rejection.
    promise.catch(() => {});
  }),
);

test(
  "reattachRun is rejected for a completed run",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const { promise } = manager.startInBackground(oneAgentScript);
    await promise; // wait for completion

    const runs = manager.listRuns();
    const runId = runs[0]?.runId;
    assert.ok(runId);
    assertRejected(await manager.reattachRun(runId), "INVALID_STATE");
  }),
);
