import { createWorkflowControlTool, type WorkflowControlRunDetails } from "../../../src/workflow/commands/tools/control.js";
import { deferredAgent, oneAgentScript, waitUntil } from "../../helpers/manager-fixtures.js";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { defaultPersistenceFs } from "../../../src/workflow/infra/persistence/fs.js";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { createRunRecordStore } from "../../../src/workflow/infra/persistence/record-store.js";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import { runRecord } from "../../../src/workflow/manager/lookup.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { registerWorkflowCommands } from "../../../src/workflow/commands/slash/workflows.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "../../helpers/mock-pi.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

const row = (runId: string, sessionId: string): PersistedRunState => ({
  runId, sessionId, workflowName: "lookup", script: "",
  status: "completed", phases: [], agents: [], logs: [],
  startedAt: "2026-12-17T00:00:00Z", updatedAt: "2026-12-17T00:00:00Z",
});

test("按运行 ID 查一个主记录，不遍历历史或修复备份", withIsolatedHome(async (cwd) => {
  const dir = workflowProjectPaths(cwd).runsDir;
  mkdirSync(dir, { recursive: true });
  const writer = createRunRecordStore(defaultPersistenceFs());
  for (let i = 0; i < 300; i++) {
    const id = `run-${i}`;
    writer.save(join(dir, `${id}.json`), row(id, i < 100 ? "ours" : "theirs"));
  }
  const real = defaultPersistenceFs();
  const opened: string[] = [];
  const persistence = createRunPersistence(cwd, {
    readdirSync: (() => assert.fail("single lookup should not list the directory")) as typeof real.readdirSync,
    readFileSync: ((file: Parameters<typeof real.readFileSync>[0], ...args: unknown[]) => {
      opened.push(String(file));
      return Reflect.apply(real.readFileSync, real, [file, ...args]);
    }) as typeof real.readFileSync,
  });
  assert.equal(persistence.find("run-23")?.sessionId, "ours");
  assert.deepEqual(opened, [join(dir, "run-23.json")]);
  opened.length = 0;
  assert.equal(persistence.find("x y"), undefined);
  assert.deepEqual(opened, []);

  writeFileSync(join(dir, "broken.json"), "{");
  writeFileSync(join(dir, "broken.json.bak"), JSON.stringify(row("broken", "ours")));
  assert.equal(persistence.find("broken"), undefined);
  assert.deepEqual(opened, [join(dir, "broken.json")]);
  assert.equal(readFileSync(join(dir, "broken.json"), "utf8"), "{");
  writer.save(join(dir, "mismatch.json"), row("some-other-id", "ours"));
  assert.equal(persistence.find("mismatch"), undefined);

  const manager = new WorkflowManager({ cwd });
  manager.setSessionId("ours");
  assert.equal(runRecord(manager, "run-23")?.runId, "run-23");
  assert.equal(runRecord(manager, "run-123"), undefined);
  manager.setSessionId("theirs");
  assert.equal(runRecord(manager, "run-123")?.runId, "run-123");
}));

test("精确查询发现外部更新才失效列表，同一毫秒的提交也不能倒退", withIsolatedHome(async (cwd) => {
  const dir = workflowProjectPaths(cwd).runsDir;
  mkdirSync(dir, { recursive: true });
  const real = defaultPersistenceFs();
  const id = "run-version";
  const path = join(dir, id + ".json");
  const writer = createRunRecordStore(real);
  const source = row(id, "ours");
  writer.save(path, source);
  let scans = 0;
  const p = createRunPersistence(cwd, {
    readdirSync: ((directory) => { scans++; return real.readdirSync(directory); }) as typeof real.readdirSync,
    openSync: () => assert.fail("previews must not open the event log"),
  });
  assert.equal(p.list()[0]?.status, "completed");
  assert.equal(p.find(id)?.status, "completed");
  assert.equal(p.list()[0]?.status, "completed");
  assert.equal(scans, 1);
  writer.save(path, { ...source, status: "running", currentPhase: "Read" });
  assert.equal(p.find(id)?.currentPhase, "Read");
  assert.equal(scans, 1);
  assert.equal(p.list()[0]?.status, "running");
  assert.equal(scans, 2);
  writer.save(path, { ...source, status: "running", currentPhase: "Write" });
  assert.equal(p.find(id)?.currentPhase, "Write");
  assert.equal(p.list()[0]?.currentPhase, "Write");
  writeFileSync(path, "{");
  assert.equal(p.find(id), undefined);
  assert.deepEqual(p.list(), []);
}));

test("斜杠 status 只读一次该运行的主头，不扫历史", withIsolatedHome(async (cwd) => {
  const manager = new WorkflowManager({ cwd, sessionId: "ours" });
  const run = row("run-status", "ours");
  manager.getPersistence().save(run);
  const real = defaultPersistenceFs();
  const reads: string[] = [];
  let scans = 0;
  Object.assign(manager.getPersistence(), createRunPersistence(cwd, {
    readdirSync: ((dir) => { scans++; return real.readdirSync(dir); }) as typeof real.readdirSync,
    readFileSync: ((path: Parameters<typeof real.readFileSync>[0], ...args: unknown[]) => {
      reads.push(String(path));
      return Reflect.apply(real.readFileSync, real, [path, ...args]);
    }) as typeof real.readFileSync,
  }));
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager, { cwd });
  await h.commands[0]!.handler("status run-status", makeNotifyCtx().ctx);
  assert.match(h.sent[0]!.content!, /run-status.*completed/);
  assert.deepEqual(reads, [join(workflowProjectPaths(cwd).runsDir, "run-status.json")]);
  assert.equal(scans, 0);
}));

test("Agent 原地停止后，冷读 list/status 与本地一致且不打开事件日志", withIsolatedHome(async (cwd) => {
  const d = deferredAgent();
  const owner = new WorkflowManager({ cwd, sessionId: "ours", agent: d.runner });
  const { runId, promise } = owner.startInBackground(oneAgentScript);
  const cold = new WorkflowManager({ cwd, sessionId: "ours" });
  let opens = 0;
  const fs = defaultPersistenceFs();
  Object.assign(cold.getPersistence(), createRunPersistence(cwd, {
    openSync: (...args) => { opens++; return fs.openSync(...args); },
  }));
  try {
    await waitUntil("running agent", () => owner.getSnapshot(runId)?.agents[0]?.status === "running", 10_000);
    const id = owner.getSnapshot(runId)!.agents[0]!.callId;
    assert.equal(owner.control("agentStop", runId, id).kind, "accepted");
    for (const manager of [owner, cold]) {
      const tool = createWorkflowControlTool({ manager });
      for (const params of [{ action: "list" }, { action: "status", runId }] as const) {
        const result = await tool.execute("test", params, undefined, undefined, makeNotifyCtx().ctx as never);
        const details = result.details as { runs?: WorkflowControlRunDetails[]; run?: WorkflowControlRunDetails };
        const info = params.action === "list" ? details.runs![0]! : details.run!;
        assert.equal(info.status, "running");
        assert.equal(info.counts.paused, 1);
        assert.equal(info.counts.running, 0);
      }
    }
    assert.equal(opens, 0);
  } finally {
    owner.control("stop", runId);
    d.resolve();
    await promise.catch(() => {});
  }
}));
