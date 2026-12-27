/**
 * 工作流文本标题跟 run.status 走，失败/中止不得写成「已完成」。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { homedir } from "node:os";
import { createWorkflowControlTool } from "../../../src/workflow/commands/tools/control.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { fakeAgent, waitUntil, withTempCwd } from "../../helpers/manager-fixtures.js";
import { registerWorkflowCommands } from "../../../src/workflow/commands/slash/workflows.js";
import { createWorkflowSnapshot, recomputeWorkflowSnapshot } from "../../../src/workflow/infra/runtime/snapshot.js";
import type { RunStatus } from "../../../src/workflow/infra/persistence/run.js";
import { renderWorkflowText } from "../../../src/workflow/ui/display/render.js";
import { tokenFigures } from "../../../src/workflow/ui/display/index.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "../../helpers/mock-pi.js";

const HEADERS: Record<RunStatus, string> = {
  pending: "工作流等待中",
  running: "工作流运行中",
  detached: "工作流已停止",
  completed: "工作流已完成",
  failed: "工作流已停止（执行失败）",
  aborted: "工作流已停止（执行中断）",
};

function snapshot() {
  return recomputeWorkflowSnapshot({
    ...createWorkflowSnapshot({ name: "audit", description: "d", phases: [{ title: "Scan" }] }),
    agents: [{ id: 1, label: "scan files", status: "done", prompt: "x" }],
  });
}

describe("renderWorkflowText headers", () => {
  it("keeps boolean completed/running labels", () => {
    const snap = snapshot();
    assert.match(renderWorkflowText(snap, true), /^工作流已完成\n/);
    assert.match(renderWorkflowText(snap, false), /^工作流运行中\n/);
  });

  it("renders an explicit run status in the header", () => {
    const snap = snapshot();
    for (const status of ["completed", "failed", "aborted", "detached"] as const) {
      const text = renderWorkflowText(snap, status);
      assert.match(text, new RegExp(`^${HEADERS[status]}\\n`));
      assert.doesNotMatch(text, /工作流运行中/);
    }
  });
});

describe("/workflows status labels retained live snapshots", () => {
  for (const status of ["completed", "failed", "aborted", "detached"] as const) {
    it(`labels a retained live snapshot as ${status}`, async () => {
      const snap = snapshot();
      const manager = {
        getRun: () => ({ runId: "run-7", status, snapshot: snap }),
        listRuns: () => [{ runId: "run-7", status }],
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
      await handler("status run-7", { ui: { notify: () => {}, setStatus: () => {} }, mode: "rpc" } as never);
      assert.match(h.sent[0]?.content ?? "", new RegExp(`^${HEADERS[status]}\\n`));
      assert.doesNotMatch(h.sent[0]?.content ?? "", /工作流运行中/);
    });
  }
});

it("slash and control ignore the previous generation during and after another process's rerun",
  { timeout: 30_000 }, withTempCwd(async (cwd) => {
    const sessionId = "owner";
    const manager = new WorkflowManager({ cwd, sessionId, agent: fakeAgent({ input: 7, total: 7 }) });
    const script = `export const meta = { name: 'status', description: 'test', phases: ['Read','Write'] }
await phase('Read')
await agent('read', { label: 'reading' })
await phase('Write')
return await agent('write', { label: 'writing' })`;
    const { runId, promise } = manager.startInBackground(script);
    await promise;
    const old = manager.getRun(runId)!;
    assert.equal(old.status, "completed");
    assert.equal(old.lease, undefined);
    const h = makeCommandRegistryPi();
    const { ctx, notified } = makeNotifyCtx();
    registerWorkflowCommands(h.pi, manager, { cwd });
    const slash = () => h.commands[0]!.handler(`status ${runId}`, ctx);
    const control = async (source: WorkflowManager, action: "status" | "list") => {
      const tool = createWorkflowControlTool({ manager: source });
      const { details } = await tool.execute("ui", action === "status" ? { action, runId } : { action }, undefined, undefined, ctx as never);
      return details;
    };
    const compare = async (status: "running" | "completed", phase: string) => {
      const cold = new WorkflowManager({ cwd, sessionId });
      const facts = await control(cold, "status");
      assert.deepEqual(await control(manager, "status"), facts);
      assert.deepEqual(await control(manager, "list"), await control(cold, "list"));
      assert.equal((facts!.run as { executionSeq: number }).executionSeq, 1);
      await slash();
      assert.match(h.sent.at(-1)!.content!, new RegExp(`：${status}\\n.*阶段：${phase}`));
    };
    const child = fork(new URL("../../fixtures/goal-recover-process.ts", import.meta.url), [cwd, sessionId, runId, homedir()]);
    const exited = once(child, "exit");
    try {
      const outcome = await Promise.race([once(child, "message").then(([v]) => v),
        exited.then(() => { throw Error("recovery stopped before dispatch"); })]);
      assert.equal(outcome.kind, "accepted");
      await waitUntil("running first phase", () => {
        const row = manager.getPersistence().loadCommitted(runId);
        return row?.currentPhase === "Read" && row.agents.some((agent) => agent.status === "running");
      }, 10_000);
      assert.equal(manager.getRun(runId), old);
      await compare("running", "Read");
      child.send("finish");
      assert.deepEqual(await exited, [0, null]);
      await compare("completed", "Write");
      manager.setSessionId("other");
      await slash();
      assert.match(notified.at(-1)!.message, /不存在/);
      assert.equal((await control(manager, "status"))?.result, "error");
      assert.deepEqual((await control(manager, "list"))?.runs, []);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  }));

it("run error follows only this generation's failing Agent, retaining rerun and replay history",
  { timeout: 30_000 }, withTempCwd(async (cwd) => {
    const calls: string[] = [];
    const factory = (fail: string) => new WorkflowManager({ cwd, sessionId: "owner", agent: {
      async run(prompt, options) {
        calls.push(prompt);
        await fakeAgent({ input: 7, total: 7 }).run(prompt, options ?? {});
        if (prompt === fail) throw new WorkflowError("failure " + calls.length, WorkflowErrorCode.AGENT_EMPTY_OUTPUT,
          { origin: "agent", retryable: false });
        return "ok";
      },
    } });
    const initial = factory("first");
    const meta = "export const meta = {name:'multi',description:'timeline',phases:['read','write']}";
    const { runId, promise } = initial.startInBackground(`${meta}
await phase('read'); await agent('first', {label:'first', retries:0});
await phase('write'); return await agent('second', {label:'second', retries:0});`);
    await promise.catch(() => {});
    const check = async (owner: WorkflowManager, seq: number, history: number) => {
      await waitUntil("rerun settled", () => owner.getRun(runId)?.status === "failed" && !owner.getRun(runId)?.lease, 10_000);
      for (const manager of [initial, owner, factory("")]) {
        const record = manager.getRunRecord(runId)!;
        assert.equal(record.executionSeq, seq);
        assert.equal(record.agents.length, history);
        assert.equal(tokenFigures(record.tokenUsage).fresh, history * 7);
        if (seq === 3) {
          assert.match(record.error!, /before agents/, "派生重跑在派发前的失败是本代的错误");
        } else {
          assert.match(record.error!, /failure/);
          const failed = record.agents.filter((agent) => agent.status === "error");
          assert.equal(failed.at(-1)?.label, "second", "失败归属本代最后一个失败的 Agent");
        }
      }
    };
    const second = factory("second");
    assert.equal((await second.recoverRun(runId, { fromStart: true }, async () => true)).kind, "accepted");
    await check(second, 1, 3);
    const third = factory("second");
    assert.equal((await third.recoverRun(runId, { callId: runId + ":1" }, async () => true)).kind, "accepted");
    await check(third, 2, 4);
    const fourth = factory("");
    assert.equal((await fourth.rerun(runId, { script: meta + "\nthrow new Error('before agents')" }, async () => true)).kind, "accepted");
    await check(fourth, 3, 4);
    assert.deepEqual(calls, ["first", "first", "second", "second"]);
  }));
