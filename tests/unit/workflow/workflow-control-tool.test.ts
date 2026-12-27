import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { Check } from "typebox/value";
import type { WorkflowSnapshot } from "../../../src/workflow/infra/runtime/snapshot.js";
import type { PersistedRunState, RunStatus } from "../../../src/workflow/infra/persistence/run.js";
import { createWorkflowControlTool } from "../../../src/workflow/commands/tools/control.js";
import type { WorkflowManager } from "../../../src/workflow/manager/index.js";
import { accepted, rejected, operationFault, type ControlAction } from "../../../src/workflow/manager/lifecycle.js";

function run(status: RunStatus = "running", runId = "audit-abc123"): PersistedRunState {
  return {
    runId,
    workflowName: "audit",
    script: "export const meta = { name: 'audit', description: 'audit' }; return await agent('x')",
    status,
    phases: ["Inspect"],
    currentPhase: "Inspect",
    agents: [
      { id: 1, label: "active scan", prompt: "scan", status: status === "running" ? "running" : "done", tokens: 30 },
      { id: 2, label: "queued check", prompt: "check", status: "queued" },
      { id: 3, label: "failed check", prompt: "fail", status: "error" },
      { id: 4, label: "optional check", prompt: "optional", status: "skipped" },
    ],
    logs: [],
    startedAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:01.000Z",
    tokenUsage: { input: 20, output: 10, total: 30 },
  };
}

function fakeManager(
  initial: PersistedRunState[],
  liveSnapshots: Record<string, WorkflowSnapshot> = {},
) {
  const runs = new Map(initial.map((item) => [item.runId, item]));
  const calls: Array<{ action: string; runId: string }> = [];
  const manager = {
    listRuns: () => [...runs.values()],
    listAllRuns: () => [...runs.values()],
    getRun: (runId: string) => liveSnapshots[runId] && {
      runId, status: runs.get(runId)?.status, executionSeq: 0, snapshot: liveSnapshots[runId],
    },
    control(action: ControlAction, runId: string, callId?: string) {
      if (action.startsWith("agent") && !callId) return rejected("INVALID_TARGET");
      calls.push({ action, runId });
      const item = runs.get(runId);
      if (!item) return rejected("NOT_FOUND");
      if (action === "pause" || action === "resume") return rejected("NOT_LOCAL");
      if (action.startsWith("agent") && !callId?.endsWith(":0")) return rejected("NO_ELIGIBLE_CALLS");
      if (action === "detach") {
        if (item.status !== "running") return rejected("INVALID_STATE");
        item.status = "detached";
      }
      if (action === "stop") {
        if (item.status !== "detached" && item.status !== "running") return rejected("INVALID_STATE");
        if (item.pauseReason === "manual_stop") return rejected("INVALID_STATE");
        item.status = "detached";
        item.pauseReason = "manual_stop";
      }
      if (action === "delete") runs.delete(runId);
      return accepted({ action, runId, executionSeq: 0, state: action === "delete" ? "deleted" : item.status });
    },
    async recoverRun(runId: string) {
      calls.push({ action: "recover", runId });
      const item = runs.get(runId);
      if (!item) return rejected("NOT_FOUND");
      item.status = "running";
      return accepted({ action: "reattach", runId, executionSeq: 1, state: "running" });
    },
  } as unknown as WorkflowManager;
  return { manager, calls };
}

async function execute(manager: WorkflowManager, params: Record<string, unknown>) {
  const tool = createWorkflowControlTool({ manager });
  return (tool.execute as any)("control-call", params, undefined, undefined, {});
}

function text(result: Awaited<ReturnType<typeof execute>>): string {
  return result.content[0].text;
}

test("workflow_control exposes list, status, stop and recover in a strict schema", () => {
  const { manager } = fakeManager([]);
  const tool = createWorkflowControlTool({ manager });

  assert.equal(tool.name, "workflow_control");

  // The top-level parameter schema MUST be `type: "object"`. A discriminated
  // Type.Union serialized to a top-level `anyOf` with no `type`, which strict
  // providers (DeepSeek) reject with "schema must be type object, got type:
  // null" — a 400 on every request. This is the regression guard for that.
  assert.equal((tool.parameters as { type?: string }).type, "object");

  // Schema level: every valid action verb is accepted; runId is optional at the
  // schema level (the per-action requirement is enforced by prepareArguments).
  assert.equal(Check(tool.parameters, { action: "list" }), true);
  assert.equal(Check(tool.parameters, { action: "status", runId: "abc" }), true);
  assert.equal(Check(tool.parameters, { action: "pause", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "resume", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "stop", runId: "abc" }), true);
  assert.equal(Check(tool.parameters, { action: "recover", runId: "abc" }), true);
  assert.equal(Check(tool.parameters, { action: "detach", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "reattach", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "suspend", runId: "abc" }), false, "暂停只叫 pause；suspend 是被禁的第五个词");
  assert.equal(Check(tool.parameters, { action: "status" }), true, "runId is optional at the schema level");
  assert.equal(Check(tool.parameters, { action: "restart", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "remove", runId: "abc" }), false);
  assert.equal(Check(tool.parameters, { action: "set_concurrency", runId: "abc", concurrency: 2 }), false);
  assert.equal(Check(tool.parameters, { action: "status", runId: "abc", extra: true }), false);

  // prepareArguments (normalizeInput) enforces the real per-action rules that the
  // permissive object schema deliberately leaves open.
  const prepare = tool.prepareArguments as (value: unknown) => unknown;
  assert.throws(() => prepare({ action: "recover" }), /requires runId/);
  assert.throws(() => prepare({ action: "status" }), /requires runId/);
  assert.throws(() => prepare({ action: "list", runId: "abc" }), /does not accept runId/);
  assert.throws(() => prepare({ action: "status", runId: "abc", extra: true }), /does not accept extra/);
  assert.throws(() => prepare({ action: "restart", runId: "abc" }), /requires action/);
});

test("list and status return stable lifecycle and observability fields", async () => {
  const { manager } = fakeManager([run()]);

  const listed = await execute(manager, { action: "list" });
  assert.match(text(listed), /^action=list result=ok runs=1\n/);
  assert.match(text(listed), /runId=audit-abc123 name="audit" status=running phase="Inspect"/);
  assert.match(text(listed), /total=4 done=0 running=1 queued=1 error=1 skipped=1 paused=0/);
  assert.match(text(listed), /active="active scan" tokens=30/);
  assert.deepEqual(listed.details, {
    action: "list",
    result: "ok",
    runs: [
      {
        runId: "audit-abc123",
        workflowName: "audit",
        status: "running",
        executionSeq: 0,
        phase: "Inspect",
        counts: { total: 4, done: 0, running: 1, queued: 1, error: 1, skipped: 1, paused: 0 },
        activeLabels: ["active scan"],
        tokenTotal: 30,
        // tokenTotal 的三个来源全是实测值，标记为 false——展示不加 "~"。
        tokenTotalEstimated: false,
      },
    ],
  });

  const status = await execute(manager, { action: "status", runId: "audit-abc123" });
  assert.match(text(status), /^action=status result=ok /);
  assert.equal(status.details.action, "status");
  assert.equal((status.details.run as { runId: string }).runId, "audit-abc123");
  assert.doesNotMatch(text(status), /\/workflows/);
});

test("status uses agent usage when the live run aggregate is lagging", async () => {
  const live: WorkflowSnapshot = {
    name: "audit",
    phases: ["Inspect"],
    currentPhase: "Inspect",
    logs: [],
    agents: [
      { id: 1, label: "estimated", prompt: "scan", status: "running", tokens: 80 },
      {
        id: 2,
        label: "reported",
        prompt: "check",
        status: "done",
        tokens: 40,
        tokenUsage: { input: 15, output: 5, total: 40, cacheRead: 20, cacheWrite: 0, cost: 0 },
      },
    ],
    agentCount: 2,
    runningCount: 1,
    doneCount: 1,
    errorCount: 0,
    tokenUsage: { input: 0, output: 0, total: 0 },
  };
  const { manager } = fakeManager([run()], { "audit-abc123": live });

  const status = await execute(manager, { action: "status", runId: "audit-abc123" });

  assert.match(text(status), /tokens=120$/);
  assert.equal((status.details.run as { tokenTotal: number }).tokenTotal, 120);
});

test("list reports an explicit empty result", async () => {
  const { manager } = fakeManager([]);
  const response = await execute(manager, { action: "list" });
  assert.equal(text(response), "action=list result=ok runs=0");
  assert.deepEqual(response.details, { action: "list", result: "ok", runs: [] });
});

test("stop retains progress and recover delegates to the shared manager", async () => {
  const fixture = fakeManager([run()]);
  const id = "audit-abc123";
  for (const [action, state] of [["stop", "detached"], ["recover", "running"]] as const) {
    const response = await execute(fixture.manager, { action, runId: id });
    assert.equal(response.details.operation.kind, "accepted");
    assert.equal(response.details.operation.value.state, state);
  }
  assert.deepEqual(fixture.calls.map((call) => call.action), ["stop", "recover"]);
});

test("stop is delegated even if the adapter has no live snapshot", async () => {
  const { manager } = fakeManager([run("detached", "cold-restart-1")]);
  const response = await execute(manager, { action: "stop", runId: "cold-restart-1" });
  assert.equal(response.details.operation.value.state, "detached");
});

test("an operation fault preserves unknown commit status in the adapter", async () => {
  const { manager } = fakeManager([run("detached", "throws-1")]);
  const fault = operationFault(new Error("disk I/O failed"), "unknown");
  manager.control = () => fault;
  const response = await execute(manager, { action: "stop", runId: "throws-1" });
  assert.deepEqual(response.details.operation, fault);
  assert.match(text(response), /提交结果未知/);
});

test("unknown IDs and illegal transitions preserve stable rejection reasons", async () => {
  const { manager } = fakeManager([run("completed"), run("running", "live-123")]);
  const unknown = await execute(manager, { action: "stop", runId: "missing" });
  assert.deepEqual(unknown.details.operation, rejected("NOT_FOUND"));
  const completed = await execute(manager, { action: "stop", runId: "audit-abc123" });
  assert.deepEqual(completed.details.operation, rejected("INVALID_STATE"));
  await execute(manager, { action: "stop", runId: "live-123" });
  const stopped = await execute(manager, { action: "stop", runId: "live-123" });
  assert.deepEqual(stopped.details.operation, rejected("INVALID_STATE"));
});

test("status marks an agent-sum-derived estimated total with ~", async () => {
  // 只有逐 agent 的数字带标记：运行级聚合未标记且更小，于是 agent 汇总赢得
  // 展示（Math.max）——被选中的那份的标记必须随行。
  const live = {
    name: "audit",
    phases: ["Inspect"],
    currentPhase: "Inspect",
    logs: [],
    agents: [
      {
        id: 1,
        label: "scan",
        phase: "Inspect",
        prompt: "scan",
        status: "running",
        tokens: 0,
        tokenUsage: { input: 0, output: 80, cacheRead: 0, cacheWrite: 0, total: 80, cost: 0, estimated: true },
      },
    ],
    agentCount: 1,
    runningCount: 1,
    doneCount: 0,
    errorCount: 0,
    tokenUsage: { input: 5, output: 5, total: 10 },
  } as unknown as WorkflowSnapshot;
  const { manager } = fakeManager([run("running")], { "audit-abc123": live });

  const status = await execute(manager, { action: "status", runId: "audit-abc123" });

  assert.match(text(status), /tokens=~80$/, "the agent-usage branch carries the flag");
  assert.equal((status.details.run as { tokenTotalEstimated?: boolean }).tokenTotalEstimated, true);
});


test("agent lifecycle uses the full call identity and preserves the receipt", async () => {
  const { manager, calls } = fakeManager([run()]);
  const response = await execute(manager, { action: "stop", scope: "agent", runId: "audit-abc123", callId: "audit-abc123:0" });
  assert.equal(response.details.operation.value.action, "agentStop");
  assert.deepEqual(calls, [{ action: "agentStop", runId: "audit-abc123" }]);
});

test("missing or ineligible agent targets do not degrade to run-level controls", async () => {
  const { manager, calls } = fakeManager([run()]);
  const missing = await execute(manager, { action: "stop", scope: "agent", runId: "audit-abc123" });
  assert.deepEqual(missing.details.operation, rejected("INVALID_TARGET"));
  assert.deepEqual(calls, []);
  const ineligible = await execute(manager, { action: "stop", scope: "agent", runId: "audit-abc123", callId: "audit-abc123:9" });
  assert.deepEqual(ineligible.details.operation, rejected("NO_ELIGIBLE_CALLS"));
});

test("delete reports the accepted receipt once, then NOT_FOUND", async () => {
  const { manager, calls } = fakeManager([run("completed")]);
  const first = await execute(manager, { action: "delete", runId: "audit-abc123" });
  assert.equal(first.details.operation.value.state, "deleted");
  assert.deepEqual(calls, [{ action: "delete", runId: "audit-abc123" }]);
  const again = await execute(manager, { action: "delete", runId: "audit-abc123" });
  assert.deepEqual(again.details.operation, rejected("NOT_FOUND"));
});

test("delete preserves a busy lease rejection", async () => {
  const { manager } = fakeManager([run("completed")]);
  manager.control = () => rejected("LEASE_BUSY");
  const result = await execute(manager, { action: "delete", runId: "audit-abc123" });
  assert.deepEqual(result.details.operation, rejected("LEASE_BUSY"));
});

/** 调用工具（execute 需要 5 个位置参数，测试里只关心前两个）。 */
function runTool(
  tool: ReturnType<typeof createWorkflowControlTool>,
  params: Record<string, unknown>,
): Promise<{ content: Array<{ type: string; text?: string }> }> {
  return (tool.execute as any)("control-call", params, undefined, undefined, {});
}

/** 工具结果里的文本块（content 是 Text|Image 联合）。 */
function bodyText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .map((item) => item.text ?? "")
    .filter(Boolean)
    .join("\n");
}

test("logs：打印日志尾部并说明一共多少行", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "control-logs-"));
  try {
    const { manager } = fakeManager([run()]);
    const runsDir = workflowProjectPaths(cwd).runsDir;
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, "audit-abc123.log"), "l1\nl2\nl3\n", "utf8");

    const tool = createWorkflowControlTool({ manager, getCwd: () => cwd });
    const result = await runTool(tool, { action: "logs", runId: "audit-abc123", lines: 2 });
    const body = bodyText(result);
    // 头部写 tail/total：只给尾巴会让人以为日志就这么短。
    assert.match(body, /日志尾部 2\/3 行/);
    assert.match(body, /l2\nl3/);
    assert.doesNotMatch(body, /l1/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("logs：没有日志文件时说明「从未写过」，不抛错", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "control-logs-none-"));
  try {
    const { manager } = fakeManager([run()]);
    const tool = createWorkflowControlTool({ manager, getCwd: () => cwd });
    const result = await runTool(tool, { action: "logs", runId: "audit-abc123" });
    const body = bodyText(result);
    assert.match(body, /读日志失败/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("logs：lines 必须是正整数（白名单与校验）", async () => {
  const { manager } = fakeManager([run()]);
  const tool = createWorkflowControlTool({ manager });
  const prepare = (tool as unknown as { prepareArguments?: (v: unknown) => unknown }).prepareArguments;
  assert.ok(prepare, "workflow_control 应提供 prepareArguments");
  assert.throws(
    () => prepare({ action: "logs", runId: "audit-abc123", lines: 0 }),
    /positive integer/,
  );
  assert.throws(() => prepare({ action: "logs", runId: "audit-abc123", callId: "x:0" }), /does not accept callId/);
  assert.deepEqual(prepare({ action: "logs", runId: "audit-abc123", lines: 5 }), {
    action: "logs",
    runId: "audit-abc123",
    lines: 5,
  });
});

test("save：把运行的脚本存成可复用 workflow，未给 runId 时取最近一条带脚本的运行", async () => {
  const stored: Array<{ name: string; description: string; script: string }> = [];
  const storage = {
    save(input: { name: string; description: string; script: string }) {
      stored.push(input);
      return { ...input, path: "/repo/.pi/workflows/saved/x.json", source: "project", savedAt: "" };
    },
  };
  const { manager, calls } = fakeManager([run()]);
  const tool = createWorkflowControlTool({ manager, getStorage: () => storage as never });
  const result = await runTool(tool, { action: "save", saveName: "audit-lite" });
  const body = bodyText(result);
  assert.match(body, /action=save result=ok name=audit-lite/);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.name, "audit-lite");
  assert.equal(stored[0]?.description, "audit");
  assert.match(stored[0]?.script ?? "", /export const meta/);
  // save 不碰运行状态。
  assert.deepEqual(calls, []);
});

test("save：缺名字、缺存储、运行没有脚本时都给出可行动的报错", async () => {
  const { manager } = fakeManager([run()]);
  const tool = createWorkflowControlTool({ manager, getStorage: () => undefined });
  const noStorage = await runTool(tool, { action: "save", saveName: "x" });
  assert.match(bodyText(noStorage), /storage is not configured/);

  const prepare = (tool as unknown as { prepareArguments?: (v: unknown) => unknown }).prepareArguments;
  assert.ok(prepare);
  assert.throws(() => prepare({ action: "save", saveName: "  " }), /non-empty saveName/);
  assert.throws(() => prepare({ action: "save", saveName: "x", lines: 3 }), /does not accept lines/);

  const scriptless = run();
  delete (scriptless as { script?: string }).script;
  const { manager: bare } = fakeManager([scriptless]);
  const withStorage = createWorkflowControlTool({
    manager: bare,
    getStorage: () => ({ save: () => ({}) }) as never,
  });
  const none = await runTool(withStorage, { action: "save", saveName: "x" });
  assert.match(bodyText(none), /no run with a script to save/);
});

test("模板保存：精确 ID 不扫列表，省略 ID 要重查可见性", async () => {
  const source = run("completed");
  const { manager } = fakeManager([source]);
  const names: string[] = [];
  const storage = { save: ({ name }: { name: string }) => { names.push(name); return { name }; } } as never;
  const tool = createWorkflowControlTool({ manager, getStorage: () => storage });
  const save = () => runTool(tool, { action: "save", saveName: "tool-name", runId: source.runId });
  const list = manager.listRuns;
  manager.listRuns = () => assert.fail("an explicit ID must not enumerate runs");
  manager.getRunRecord = (id) => id === source.runId ? source : undefined;
  assert.match(bodyText(await save()), /result=ok/);
  assert.deepEqual(names, ["tool-name"]);
  manager.listRuns = list;
  manager.getRunRecord = () => undefined;
  assert.match(bodyText(await runTool(tool, { action: "save", saveName: "hidden" })), /no run with a script/);
  assert.deepEqual(names, ["tool-name"]);
});
