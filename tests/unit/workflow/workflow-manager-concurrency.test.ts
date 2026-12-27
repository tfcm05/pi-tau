import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { fakeAgent, oneAgentScript, withTempCwd } from "../../helpers/manager-fixtures.js";

// ─── parallel() concurrency tests ───────────────────────────────────────────

test(
  "parallel executes all items",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const script = `export const meta = { name: 'parallel_count', description: 'count parallel agents' }
const results = await parallel([1,2,3].map(n => () => agent('task ' + n)))
return results`;
    const result = await manager.runSync(script);
    assert.equal(result.agentCount, 3, "parallel should execute all 3 agents");
    assert.ok(Array.isArray(result.result), "result should be an array");
    assert.equal(result.result.length, 3);
  }),
);

test(
  "parallel returns results in order",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({
      cwd,
      agent: {
        async run(prompt: string) {
          return prompt;
        },
      },
    });
    const script = `export const meta = { name: 'parallel_order', description: 'check parallel order' }
const results = await parallel([1,2,3].map(n => () => agent('task ' + n)))
return results`;
    const result = await manager.runSync(script);
    assert.equal(result.agentCount, 3, "3 agents should have run");
    assert.deepEqual(result.result, ["task 1", "task 2", "task 3"], "parallel should return results in input order");
  }),
);

test(
  "parallel with empty array returns empty",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent() });
    const script = `export const meta = { name: 'parallel_empty', description: 'empty parallel' }
const results = await parallel([])
return results`;
    const result = await manager.runSync(script);
    assert.ok(Array.isArray(result.result), "result should be an array");
    assert.equal(result.result.length, 0, "empty parallel should return empty array");
    assert.equal(result.agentCount, 0, "no agents should run with empty parallel");
  }),
);

test(
  "persistAgentSessions plumbs through the manager into runWorkflow options",
  withTempCwd(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: fakeAgent(), persistAgentSessions: true });
    // The manager forwards the flag on every runWorkflow call; it is captured at
    // construction into the manager's resolved config (see src/workflow/manager/config.ts)
    // and defaults to false when omitted. White-box on purpose: the observable
    // effect (per-agent persisted sessions) is covered by the sessionName test.
    type ConfigFace = { config: { persistAgentSessions: boolean } };
    assert.equal((manager as unknown as ConfigFace).config.persistAgentSessions, true);

    const defaulted = new WorkflowManager({ cwd, agent: fakeAgent() });
    assert.equal((defaulted as unknown as ConfigFace).config.persistAgentSessions, false);

    // The run still completes normally with the flag set (injected agent
    // runner, so no real session is created here).
    const result = await manager.runSync(oneAgentScript);
    assert.equal(result.agentCount, 1);
  }),
);

test(
  "agents receive an identifiable sessionName (workflow:<runId> <label>) for persisted sessions",
  withTempCwd(async (cwd) => {
    const seen: Array<{ label?: string; sessionName?: string }> = [];
    const manager = new WorkflowManager({
      cwd,
      persistAgentSessions: true,
      agent: {
        async run(_prompt: string, options?: { label?: string; sessionName?: string }) {
          seen.push({ label: options?.label, sessionName: options?.sessionName });
          return "ok";
        },
      },
    });
    const result = await manager.runSync(oneAgentScript);
    assert.equal(result.agentCount, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].label, "a");
    // runWorkflow now uses the managed run's persisted id (slug + generateRunId)
    // so result.runId / session names line up with listRuns()/resume().
    assert.match(seen[0].sessionName ?? "", /^workflow:tracked-demo-[a-z0-9-]+ a$/);
  }),
);
