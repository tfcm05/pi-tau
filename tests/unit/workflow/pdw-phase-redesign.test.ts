import { lastMatching } from "../../../src/workflow/infra/runtime/records.js";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { createWorkflowTool } from "../../../src/workflow/commands/tools/workflow.js";
import { createWorkflowControlTool } from "../../../src/workflow/commands/tools/control.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { beforeAgentDispatch, WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import type { AgentUsage } from "../../../src/workflow/infra/runtime/agent-usage.js";
import { WorkflowAgent } from "../../../src/workflow/agents/agent/runner.js";
import { managedAgentTree, openManagedAgentSession } from "../../../src/workflow/agents/agent/session-files.js";
import { getAgentSessionFactory, installHostCreateAgentSession } from "../../../src/workflow/agents/agent/host-sdk.js";
import { assertAccepted, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { recoveryHistory } from "../../../src/workflow/manager/recovery.js";
import { parseWorkflowScript } from "../../../src/workflow/script/parse.js";

const script = [
  "export const meta = { name: 'v3', description: 'v3 phase barrier', phases: ['Prepare', 'Check', 'Report'] }",
  "await agent('initial')",
  "phase('Check')",
  "try { await parallelSettled([() => agent('B'), () => agent('A')]) } catch {}",
  "phase('Report')",
  "return await agent('later')",
].join("\n");

async function start(manager: WorkflowManager, cwd: string, source = script): Promise<string> {
  const workflow = createWorkflowTool({ manager, cwd });
  const result = await (workflow.execute as any)("workflow-main", { script: source }, undefined, undefined, {});
  return result.details.runId as string;
}
async function recover(manager: WorkflowManager, runId: string) {
  return (createWorkflowControlTool({ manager }).execute as any)("control-main", { action: "recover", runId }, undefined, undefined, {});
}

test("main Agent tool safely recovers only B in its original concurrent Phase after a cold reopen", withTempCwd(async (cwd) => {
  let runId = "";
  let initialManager: WorkflowManager;
  let blocked = true;
  const calls: string[] = [];
  let unblock!: (value: string) => void;
  const running = new Promise<string>((resolve) => { unblock = resolve; });
  const agent = { async run(prompt: string) {
    calls.push(prompt);
    if (prompt === "B") {
      if (!blocked) return running;
      await waitUntil("A's checkpoint", () => !!runId &&
        (initialManager.getPersistence().readJournal(runId) ?? []).some((row) => row.result === "A-ok"), 10_000);
      throw beforeAgentDispatch(new WorkflowError("model unavailable at native preflight", WorkflowErrorCode.MODEL_NOT_FOUND));
    }
    return prompt + "-ok";
  } };
  initialManager = new WorkflowManager({ cwd, agent, concurrency: 2 });
  initialManager.setSessionId("main-1");
  runId = await start(initialManager, cwd);
  const disk = initialManager.getPersistence();
  await waitUntil("phase failure", () => disk.loadCommitted(runId)?.status === "failed", 12_000);
  assert.equal(disk.loadCommitted(runId)?.errorCode, "PHASE_INCOMPLETE");
  assert.equal(disk.loadCommitted(runId)?.currentPhase, "Check");
  assert.deepEqual(calls, ["initial", "B", "A"]);
  assert.equal(initialManager.canContinueFailedPhase(runId), true, JSON.stringify(disk.loadCommitted(runId), null, 2));
  const wrongSession = new WorkflowManager({ cwd, agent });
  wrongSession.setSessionId("other");
  assert.notEqual((await recover(wrongSession, runId)).details.result, "accepted");
  blocked = false;
  const manager = new WorkflowManager({ cwd, agent });
  manager.setSessionId("main-1");
  try {
    const outcomes = await Promise.all([recover(manager, runId), manager.recoverRun(runId)]);
    const accepted = outcomes.filter((entry) => entry.kind === "accepted" || entry.details?.result === "accepted");
    assert.equal(accepted.length, 1);
    await waitUntil("only B starts", () => calls.length === 4);
    assert.equal(calls.at(-1), "B");
    assert.equal(calls.includes("later"), false);
  } finally {
    unblock("B-ok");
  }
  await waitUntil("report completes", () => disk.loadCommitted(runId)?.status === "completed");
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 1);
  assert.deepEqual(calls, ["initial", "B", "A", "B", "later"]);
}));

test("a settled promise or caught error is not proof a failed Agent can be repeated", withTempCwd(async (cwd) => {
  const hits: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt: string) {
    hits.push(prompt);
    if (prompt === "B") return Promise.reject(Error("connection closed after send"));
    return prompt;
  } } });
  const runId = await start(manager, cwd);
  await waitUntil("unsafe failure", () => manager.getPersistence().loadCommitted(runId)?.status === "failed");
  assert.equal((await recover(manager, runId)).details.operation.reason, "RECOVERY_EVIDENCE_REQUIRED");
  assert.equal(hits.filter((p) => p === "B").length, 1);
  assert.equal(hits.includes("later"), false);
}));

test("a fire-and-forget Agent cannot race a declared Phase change", withTempCwd(async (cwd) => {
  let release!: (value: string) => void;
  const held = new Promise<string>((resolve) => { release = resolve; });
  const hits: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt: string) {
    hits.push(prompt);
    if (prompt === "a") return held;
    return prompt;
  } } });
  const run = manager.startInBackground('export const meta={name:"f",description:"f",phases:["A","B"]}; void agent("a"); phase("B"); return agent("b")', undefined, { settleAbortGraceMs: 40 });
  try {
    await assert.rejects(run.promise, (error: WorkflowError) => error.code === "PHASE_INCOMPLETE");
    assert.equal(hits.includes("b"), false);
  } finally {
    release("ok");
    await waitUntil("release settles", () => !manager.getRun(run.runId)?.lease);
  }
}));

test("Pi-native persistence off/on and branching from an older leaf (no generic resume entry)", withTempCwd(async (cwd) => {
  const savedFactory = getAgentSessionFactory();
  const fx = createFauxCore({});
  fx.setResponses([fauxAssistantMessage("memory-only"), fauxAssistantMessage("first"), fauxAssistantMessage("second"), fauxAssistantMessage("branch")]);
  const observations: string[][] = [];
  const providerTotals: number[] = [];
  const reportedTotals: number[] = [];
  let failBaseline = false;
  let disposed = 0;
  installHostCreateAgentSession(async (options) => {
    const created = await createAgentSession(options);
    const { session } = created;
    session.agent.streamFunction = fx.streamSimple;
    session.agent.state.model = fx.getModel();
    observations.push(session.sessionManager.getBranch().filter((e) => e.type === "message").map((e) => e.id));
    session.prompt = async (text) => {
      await session.agent.prompt(text);
      const message = session.messages.at(-1);
      assert.ok(message?.role === "assistant" && message.usage.totalTokens > 0);
      providerTotals.push(message.usage.totalTokens);
    };
    if (failBaseline) {
      const getStats = session.getSessionStats.bind(session);
      session.getSessionStats = () => {
        session.getSessionStats = getStats;
        throw Error("baseline unavailable");
      };
    }
    const dispose = session.dispose.bind(session);
    session.dispose = () => { disposed++; dispose(); };
    return created;
  });
  try {
    const dir = workflowProjectPaths(cwd).agentSessionsDir;
    const events: Array<{ sessionId: string; sessionFile?: string }> = [];
    const options = {
      onSessionCreated: (event: typeof events[number]) => events.push(event),
      onUsage: ({ total }: AgentUsage) => reportedTotals.push(total),
    };
    await new WorkflowAgent({ cwd }).run("memory only", options);
    assert.equal(existsSync(dir), false);
    assert.equal(events.at(-1)?.sessionFile, undefined);
    const live = new WorkflowAgent({ cwd, persistAgentSessions: true });
    await live.run("one", { ...options, thread: "design" });
    const first = events.at(-1)!;
    assert.ok(first.sessionFile);
    const original = openManagedAgentSession(cwd, first.sessionFile, first.sessionId)!;
    const leaf = original.getLeafId()!;
    assert.ok(leaf);
    const disposedBefore = disposed;
    failBaseline = true;
    await assert.rejects(live.run("not sent", { ...options, thread: "design" }), /baseline unavailable/);
    failBaseline = false;
    assert.equal(disposed, disposedBefore + 1);
    assert.deepEqual(reportedTotals, providerTotals);
    assert.equal(providerTotals.length, 2);
    assert.equal(openManagedAgentSession(cwd, first.sessionFile, first.sessionId)?.getLeafId(), leaf);
    await live.run("two", { ...options, thread: "design" });
    const second = events.at(-1)!;
    assert.deepEqual(second, first);
    const originalLoaded = openManagedAgentSession(cwd, second.sessionFile!, second.sessionId)!;
    assert.notEqual(originalLoaded.getLeafId(), leaf);
    const originalBytes = readFileSync(first.sessionFile);
    assert.equal(managedAgentTree(cwd, first.sessionFile, first.sessionId)?.some((entry) => entry.entryId === leaf), true);
    const newerRunner = new WorkflowAgent({ cwd, persistAgentSessions: true });
    await newerRunner.run("selected leaf", { ...options, sessionFork: {
      sessionId: first.sessionId, sessionFile: first.sessionFile, branchEntryId: leaf,
    } });
    const branch = events.at(-1)!;
    assert.notEqual(branch.sessionId, first.sessionId);
    assert.notEqual(branch.sessionFile, first.sessionFile);
    assert.deepEqual(readFileSync(first.sessionFile), originalBytes);
    assert.equal(observations.at(-1)?.at(-1), leaf);
    const reopened = openManagedAgentSession(cwd, branch.sessionFile!, branch.sessionId);
    assert.ok(reopened);
    const entries = reopened.getBranch().filter((e) => e.type === "message");
    assert.equal(entries.at(-2)?.parentId, leaf);
    assert.ok(branch.sessionFile?.startsWith(dir + "/"));
    assert.equal(providerTotals.length, 4);
    assert.deepEqual(reportedTotals, providerTotals);
    assert.equal((await SessionManager.list(cwd)).some((item) => item.path === first.sessionFile || item.path === branch.sessionFile), false);
    const freshProcess = spawnSync(process.execPath, [
      "--experimental-transform-types", "--import", "./tests/harness/ts-js-resolve.mjs", "--input-type=module", "-e",
      'import { SessionManager } from "@earendil-works/pi-coding-agent"; const [file, cwd] = process.argv.slice(1); const open = SessionManager.open(file); console.log(JSON.stringify({ id: open.getSessionId(), visible: (await SessionManager.list(cwd)).some((entry) => entry.path === file) }));',
      branch.sessionFile!, cwd,
    ], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
    assert.equal(freshProcess.status, 0, freshProcess.stderr);
    assert.deepEqual(JSON.parse(freshProcess.stdout), { id: branch.sessionId, visible: false });
    assert.equal(openManagedAgentSession(cwd, join(dir, "missing.jsonl"), first.sessionId), undefined);
  } finally {
    installHostCreateAgentSession(savedFactory);
  }
}));

test("manager branches from an assistant node in the same Workflow runId without recounting inherited usage", withTempCwd(async (cwd) => {
  const savedFactory = getAgentSessionFactory();
  const fx = createFauxCore({});
  fx.setResponses([fauxAssistantMessage("initial result"), fauxAssistantMessage("new branch result")]);
  const sourceLeaves: Array<string | null> = [];
  const providerTotals: number[] = [];
  installHostCreateAgentSession(async (options) => {
    const created = await createAgentSession(options);
    const { session } = created;
    sourceLeaves.push(session.sessionManager.getLeafId());
    session.agent.streamFunction = fx.streamSimple;
    session.agent.state.model = fx.getModel();
    session.prompt = async (text) => {
      await session.agent.prompt(text);
      const message = session.messages.at(-1);
      assert.ok(message?.role === "assistant" && message.usage.totalTokens > 0);
      providerTotals.push(message.usage.totalTokens);
    };
    return created;
  });
  try {
    const manager = new WorkflowManager({ cwd, persistAgentSessions: true });
    const { runId } = await manager.runSync('export const meta={name:"native",description:"native"}; return agent("original")');
    const disk = manager.getPersistence();
    const first = disk.loadCommitted(runId!)!;
    const agent = first.agents[0]!;
    assert.ok(agent.sessionFile && agent.sessionId && agent.callId);
    const tree = managedAgentTree(cwd, agent.sessionFile, agent.sessionId);
    // An assistant node carries its provider usage into the copied Pi session.
    const from = tree?.find((entry) => entry.role === "assistant")?.entryId;
    assert.ok(from);
    const original = readFileSync(agent.sessionFile);
    const coldManager = new WorkflowManager({ cwd, persistAgentSessions: true });
    const rejected = await coldManager.branchAgentStep(runId!, agent.callId, "not-present", async () => true);
    assert.equal(rejected.kind, "rejected");
    const preview = await coldManager.branchAgentStep(runId!, agent.callId, from);
    assert.equal(preview.kind, "confirmation-required");
    assertAccepted(await coldManager.branchAgentStep(runId!, agent.callId, from, async () => true));
    await waitUntil("native fork settles", () => disk.loadCommitted(runId!)?.status === "completed");
    const resulting = disk.loadCommitted(runId!)!;
    assert.equal(resulting.executionSeq, 1);
    assert.equal(providerTotals.length, 2);
    assert.equal(first.tokenUsage?.total, providerTotals[0]);
    assert.deepEqual(resulting.attemptUsage?.map(({ executionSeq, usage }) => [executionSeq, usage.total]), [
      [0, providerTotals[0]], [1, providerTotals[1]],
    ]);
    assert.equal(resulting.tokenUsage?.total, providerTotals[0]! + providerTotals[1]!);
    assert.deepEqual(coldManager.listRuns().map((item) => item.runId), [runId]);
    const newAgent = lastMatching(resulting.agents, (row) => row.callId === agent.callId);
    assert.ok(newAgent?.sessionFile);
    assert.notEqual(newAgent.sessionFile, agent.sessionFile);
    assert.equal((await coldManager.branchAgentStep(runId!, agent.callId, from, undefined, agent.sessionId)).kind, "rejected");
    assert.deepEqual(readFileSync(agent.sessionFile), original);
    assert.equal(sourceLeaves.at(-1), from);
  } finally {
    installHostCreateAgentSession(savedFactory);
  }
}));

test("bounded automatic retries require confirmed pre-dispatch failure; uncertain attempts never auto-repeat", withTempCwd(async (cwd) => {
  const counts = new Map<string, number>();
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt: string) {
    const count = (counts.get(prompt) ?? 0) + 1;
    counts.set(prompt, count);
    if (prompt === "known" && count === 1) throw beforeAgentDispatch(new WorkflowError("prelaunch transient", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent", retryable: true }));
    if (prompt === "unknown") throw new WorkflowError("late failure", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { origin: "agent", retryable: true });
    return "done";
  } } });
  const source = (prompt: string) => `export const meta={name:"v3_retry",description:"retry"}; return agent("${prompt}", { retries: 1 });`;
  await manager.runSync(source("known"));
  await assert.rejects(manager.runSync(source("unknown")));
  assert.deepEqual(Object.fromEntries(counts), { known: 2, unknown: 1 });
}));

test("manual stop is not an execution grant for either model-facing recovery tool", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run() { assert.fail("manual stop was bypassed"); } } });
  const disk = manager.getPersistence();
  const runId = "manual-stop";
  const lease = disk.acquireRunLease(runId)!;
  const now = new Date().toISOString();
  const saved = { runId, status: "running" as const, executionSeq: 0, workflowName: "manual", script,
    phases: [], agents: [], logs: [], startedAt: now, updatedAt: now };
  try {
    disk.save(saved, { lease, expectedSeq: null });
    disk.save({ ...saved, status: "detached", pauseReason: "manual_stop" }, { lease, expectedSeq: 0 });
  } finally {
    disk.releaseRunLease(lease);
  }
  assert.equal((await recover(manager, runId)).details.operation.reason, "INVALID_STATE");
  const legacy = createWorkflowTool({ manager, cwd });
  const result = await (legacy.execute as any)("legacy", { reattachFromRunId: runId }, undefined, undefined, {});
  assert.equal(result.details.operation.reason, "INVALID_STATE");
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 0);
}));

test("a crash after durable attempt-started blocks even an explicitly confirmed rerun", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run() { assert.fail("unreconciled attempt was repeated"); } } });
  const disk = manager.getPersistence();
  const runId = "lost-receipt";
  const lease = disk.acquireRunLease(runId)!;
  const now = new Date().toISOString();
  const saved = { runId, status: "running" as const, executionSeq: 0, workflowName: "unknown", script,
    phases: ["Prepare"], agents: [], logs: [], startedAt: now, updatedAt: now };
  const owner = { lease, expectedSeq: 0 };
  try {
    disk.save(saved, { lease, expectedSeq: null });
    disk.appendCallFact(runId, { kind: "accepted", hash: "old-call", frameId: runId, callIndex: 0, replayUnit: "serial", phase: "Prepare", receipts: 1 }, owner);
    disk.appendCallFact(runId, { kind: "attempt-started", frameId: runId, callIndex: 0, attemptSeq: 1 }, owner);
    disk.save({ ...saved, status: "detached" }, owner);
  } finally {
    disk.releaseRunLease(lease);
  }
  const confirm = async () => { assert.fail("confirmation is not evidence of prior settlement"); return true; };
  assert.deepEqual(await manager.recoverRun(runId, { fromStart: true }, confirm), { kind: "rejected", reason: "RECOVERY_EVIDENCE_REQUIRED" });
  assert.deepEqual(await manager.recoverRun(runId, { fromStart: true, destination: "new" }, confirm), { kind: "rejected", reason: "RECOVERY_EVIDENCE_REQUIRED" });
  assert.equal(disk.loadCommitted(runId)?.executionSeq, 0);
}));

test("contradictory late non-dispatch cannot erase the evidence of a completed attempt", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run() { assert.fail("damaged receipt was accepted"); } } });
  const disk = manager.getPersistence();
  const runId = "contradictory-receipt";
  const lease = disk.acquireRunLease(runId)!;
  const time = new Date().toISOString();
  const saved = { runId, status: "running" as const, executionSeq: 0, workflowName: "contradictory", script,
    phases: [], agents: [], logs: [], startedAt: time, updatedAt: time };
  const owner = { lease, expectedSeq: 0 };
  try {
    const base = { frameId: runId, callIndex: 0 };
    disk.save(saved, { lease, expectedSeq: null });
    disk.appendCallFact(runId, { ...base, kind: "accepted", hash: "id", replayUnit: "serial", phase: "Prepare", receipts: 1 }, owner);
    for (const kind of ["attempt-started", "attempt-settled", "attempt-not-dispatched"] as const) {
      disk.appendCallFact(runId, { ...base, kind, attemptSeq: 1 }, owner);
    }
    disk.save({ ...saved, status: "detached" }, owner);
  } finally {
    disk.releaseRunLease(lease);
  }
  assert.deepEqual(await manager.recoverRun(runId, { fromStart: true }, async () => true),
    { kind: "fault", error: { code: "CHECKPOINT_UNAVAILABLE", commit: "not-committed" } });
}));

test("ungrouped workflow: direct Agent list and safe first-call recovery after reopening", withTempCwd(async (cwd) => {
  const hits: string[] = [];
  const agent = { async run(prompt: string) {
    hits.push(prompt);
    if (hits.length === 1) throw beforeAgentDispatch(new WorkflowError("preflight", WorkflowErrorCode.MODEL_NOT_FOUND));
    return prompt;
  } };
  const manager = new WorkflowManager({ cwd, agent });
  manager.setSessionId("main");
  const runId = await start(manager, cwd, 'export const meta={name:"solo",description:"solo"}; await agent("one", { label: "first call" }); return agent("two")');
  const disk = manager.getPersistence();
  await waitUntil("preflight fails", () => disk.loadCommitted(runId)?.status === "failed");
  const reopened = new WorkflowManager({ cwd, agent });
  reopened.setSessionId("main");
  assert.equal((await recover(reopened, runId)).details.result, "accepted");
  await waitUntil("second call done", () => disk.loadCommitted(runId)?.status === "completed");
  assert.deepEqual(hits, ["one", "one", "two"]);
  assert.deepEqual(disk.loadCommitted(runId)?.phases, []);
  const record = disk.loadCommitted(runId)!;
  assert.deepEqual(record.phases, [], "未分组工作流不合成阶段");
  assert.equal(record.agents[0]?.label, "first call");
  assert.equal(record.agents[0]?.phase, undefined, "未分组时不编造阶段名");
  assert.equal(record.status, "completed");
}));

test("explicit stages: cannot skip a stage with Agent options or silently return before the last one", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run(p: string) { return p; } } });
  const meta = 'export const meta={name:"grouped",description:"two",phases:["One","Two","Three"]}; ';
  await assert.rejects(manager.runSync(meta + 'return agent("x", {phase:"Three"})'), { code: "PHASE_INCOMPLETE" });
  await assert.rejects(manager.runSync(meta + 'return "early"'), { code: "PHASE_INCOMPLETE" });
  assert.throws(() => parseWorkflowScript(meta.replace('"Two"', '{title:"One"}') + 'return "bad"'), /unique titles/);
  const { runId } = await manager.runSync(meta + 'await agent("a"); await phase("Two"); await agent("b"); return agent("c",{phase:"Three"})');
  const record = manager.getRunRecord(runId!)!;
  assert.deepEqual(record.phases, ["One", "Two", "Three"]);
  assert.equal(record.agents[0]?.phase, "One");
}));

test("shortened concurrent recovery window closes the admission gate rather than hanging a waiting sibling", async () => {
  const accepted = [0, 1].map(callIndex => ({ kind: "accepted" as const, callIndex, executionSeq: 0, frameId: "r", hash: "hash" + callIndex,
    receipts: 1 as const, fanout: 1, replayUnit: "root" as const }));
  const now = new Date().toISOString();
  const history = recoveryHistory({ runId: "r", script, workflowName: "example", executionSeq: 0,
    status: "failed", phases: [], agents: [], logs: [], startedAt: now, updatedAt: now, callFacts: accepted }, []);
  const view = history.phaseView(history.phaseContinuation()!);
  const wait = view.onReplayDecision(accepted[0]!, false);
  assert.ok(wait);
  view.onFanoutClosed(1);
  await assert.rejects(wait, { code: "CHECKPOINT_UNAVAILABLE" });
});

test("review helpers cannot silently cross an explicit barrier with failed reviewers", withTempCwd(async (cwd) => {
  const calls: string[] = [];
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt: string) {
    calls.push(prompt);
    if (prompt === "later") return "unexpected";
    throw new WorkflowError("reviewer unavailable", WorkflowErrorCode.MODEL_NOT_FOUND);
  } } });
  for (const review of ['verify("claim", {reviewers:1})', 'judgePanel(["one"], {judges:1})', "completenessCheck({}, [])"]) {
    const source = `export const meta={name:"review",description:"review",phases:["Check","Report"]};
      await ${review}; await phase("Report"); return agent("later")`;
    await assert.rejects(manager.runSync(source), { code: "PHASE_INCOMPLETE" });
  }
  assert.equal(calls.includes("later"), false);
  assert.equal(calls.length, 3);
}));
