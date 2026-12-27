import assert from "node:assert/strict";
import test from "node:test";
import { createRunPersistence } from "../../../src/workflow/infra/persistence/run.js";
import { WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, deferredAgent, oneAgentScript, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";

const meta = 'export const meta = { name: "fact-test", description: "records call facts" }';

for (const rejectedKind of ["accepted", "attempt-started"] as const) {
  test(`failure to commit ${rejectedKind} stops dispatch, even if the script catches`, withTempCwd(async (cwd) => {
    let dispatched = 0;
    const manager = new WorkflowManager({ cwd, agent: { async run() { dispatched++; return "wrong"; } } });
    const disk = manager.getPersistence();
    const append = disk.appendCallFact;
    disk.appendCallFact = (runId, fact, owner) => {
      if (fact.kind === rejectedKind) {
        // Reject at the actual write fence, not in the agent's execution path.
        append(runId, fact, { ...owner, expectedSeq: -1 });
      } else append(runId, fact, owner);
    };
    const { runId, promise } = manager.startInBackground(`${meta}
      try { await agent("must not run"); } catch {}
      return "script tried to continue";`);
    await assert.rejects(promise, { code: WorkflowErrorCode.EXECUTION_OWNERSHIP_LOST });
    assert.equal(dispatched, 0);
    assert.deepEqual(disk.loadCommitted(runId)?.callFacts?.map((f) => f.kind),
      rejectedKind === "accepted" ? [] : ["accepted"]);
  }));
}

test("failed concurrent and nested calls leave exact positions without a success journal", withTempCwd(async (cwd) => {
  const child = `${meta}\nreturn agent("nested", { label: "same" });`;
  const script = `${meta}
    await parallelSettled([
      () => agent("first", { label: "same", retries: 1 }),
      () => agent("last", { label: "same" }),
    ]);
    return workflow(${JSON.stringify(child)});`;
  const manager = new WorkflowManager({ cwd, agent: { async run() { return ""; } } });
  const { runId, promise } = manager.startInBackground(script);
  await assert.rejects(promise, { code: WorkflowErrorCode.AGENT_EMPTY_OUTPUT });
  const disk = createRunPersistence(cwd);
  const facts = disk.loadCommitted(runId)?.callFacts ?? [];
  assert.equal(disk.readJournal(runId)?.length ?? 0, 0);
  assert.deepEqual(facts.flatMap((f) => f.kind === "accepted" ? [[f.frameId, f.callIndex, f.replayUnit]] : []), [
    [runId, 0, "root"], [runId, 1, "root"], [`${runId}-nested1`, 0, "root"],
  ]);
  assert.deepEqual(facts.flatMap((f) => f.kind === "attempt-started" && f.frameId === runId && f.callIndex === 0
    ? [f.attemptSeq] : []), [1], "empty output does not prove safe retry");
  assert.ok(facts.every((f) => f.executionSeq === 0));
}));

test("a queued call has admission but no attempt, and detach preserves both kinds of evidence", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const manager = new WorkflowManager({ cwd, agent: agent.runner });
  const { runId, promise } = manager.startInBackground(`${meta}
    return parallel([() => agent("starts"), () => agent("stays queued")]);`, undefined, { concurrency: 1 });
  const disk = createRunPersistence(cwd);
  await waitUntil("queued call and active attempt recorded", () => {
    const facts = disk.loadCommitted(runId)?.callFacts;
    return facts?.some((f) => f.kind === "attempt-started") === true && facts.some((f) => f.callIndex === 1);
  });
  assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
  await assert.rejects(promise);
  assert.deepEqual(disk.loadCommitted(runId)?.callFacts?.filter((f) => f.callIndex === 1).map((f) => f.kind), ["accepted"]);
}));

test("runner observes its committed attempt before dispatch; reattach does not rewrite its provenance", withTempCwd(async (cwd) => {
  const agent = deferredAgent();
  const disk = createRunPersistence(cwd);
  const seen: number[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt, options) {
    const fact = disk.loadCommitted(runId)?.callFacts?.at(-1);
    assert.equal(fact?.kind, "attempt-started");
    seen.push(fact.executionSeq);
    return agent.runner.run(prompt, options);
  } } });
  const { runId, promise } = manager.startInBackground(oneAgentScript);
  await waitUntil("first dispatch", () => seen.length === 1);
  assertAccepted(manager.control("detach", runId), "detach 应被接纳", { action: "detach", runId, state: "detached" });
  await assert.rejects(promise);
  assertAccepted(await manager.rerun(runId, { forceLiveFrom: { callIndex: 0 } }, async () => true),
    "确认后应接纳重跑", { action: "rerun", runId, state: "running" });
  agent.resolve();
  await waitUntil("replacement completed", () => disk.loadPreview(runId)?.status === "completed");
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(disk.loadCommitted(runId)?.callFacts?.map((f) => [f.executionSeq, f.kind]), [
    [0, "accepted"], [0, "attempt-started"], [0, "attempt-settled"],
    [1, "accepted"], [1, "attempt-started"], [1, "attempt-settled"],
  ]);
}));
