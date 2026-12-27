/**
 * 单次重跑（时间轴「改一条消息再跑」的执行侧）：
 *  - `promptOverride` 把某个 callId 的提问换成编辑后的版本；
 *  - 该调用的 journal 哈希因此不再命中 → 从它起实时重跑；
 *  - 新结果以同一 (runId, index) 覆盖旧条目，后续调用继续；
 *  - 带 `sessionFile` 时从该子会话分叉（单线路，不留旧分支）。
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/index.js";
import { journalMap, waitStatus } from "../../helpers/run.js";
import { withTempCwd } from "../../helpers/temp.js";
import { assertAccepted, assertRejected } from "../../helpers/manager-fixtures.js";
import { runWorkflow, type JournalEntry } from "../../../src/workflow/index.js";

const THREE = `
  export const meta = { name: "three-step", description: "t" };
  const a = await agent("one");
  const b = await agent("two");
  const c = await agent("three");
  return { a, b, c };
`;

test("改写第二步提问：前一步回放，改的那步与后续 live，结果被覆盖", async () => {
  const runId = "override-1";
  const journal: JournalEntry[] = [];
  await runWorkflow(THREE, {
    agent: { async run(prompt: string) { return `cached:${prompt}`; } },
    persistLogs: false,
    runId,
    onAgentJournal: (entry) => journal.push(entry),
  });

  const nextJournal: JournalEntry[] = [];
  const live: string[] = [];
  const result = await runWorkflow<{ a: string; b: string; c: string }>(THREE, {
    agent: {
      async run(prompt: string) {
        live.push(prompt);
        return `live:${prompt}`;
      },
    },
    persistLogs: false,
    runId,
    replayJournal: journalMap(runId, journal),
    promptOverride: { callId: `${runId}:1`, prompt: "two-edited" },
    onAgentJournal: (entry) => nextJournal.push(entry),
  });

  assert.deepEqual(live, ["two-edited", "three"], "只有被改的那步及其后续实时重跑");
  assert.equal(result.result.a, "cached:one", "前一步仍走回放");
  assert.equal(result.result.b, "live:two-edited");
  assert.equal(result.result.c, "live:three");

  // 覆盖：同一 index 的新条目压过旧条目（读侧按 (runId,index) 取最后一条）。
  // 重放时必须带同一个改写意图——否则 hash 与旧条目对不上，本来就会 live。
  const merged = new Map<string, JournalEntry>();
  for (const entry of [...journal, ...nextJournal]) merged.set(`${entry.runId ?? runId}:${entry.index}`, entry);
  const replayAll = await runWorkflow<{ a: string; b: string; c: string }>(THREE, {
    agent: { async run(prompt: string) { throw new Error(`should replay, got ${prompt}`); } },
    persistLogs: false,
    runId,
    replayJournal: merged,
    promptOverride: { callId: `${runId}:1`, prompt: "two-edited" },
  });
  assert.deepEqual(replayAll.result, { a: "cached:one", b: "live:two-edited", c: "live:three" });
});

test("manager.resume 带 promptOverride：跑完的运行改写一步后重跑，最终结果更新", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({ cwd, agent: { async run(prompt: string) { return `v1:${prompt}`; } } });
  const { runId } = await manager.startInBackground(THREE);
  await waitStatus(manager, runId, "completed");
  assert.deepEqual(manager.getPersistence().load(runId)?.result, { a: "v1:one", b: "v1:two", c: "v1:three" });

  // 改写一步改变调用指纹：显式 rerun 才能表达这个意图，reattachRun 没有这条路。
  assertRejected(await manager.reattachRun(runId, { expectedDefinition: { script: `${THREE}\n// edited` } }),
    "DEFINITION_CHANGED");
  const resumed = await manager.rerun(runId, { promptOverride: { callId: `${runId}:1`, prompt: "two-edited" } },
    async () => true);
  assertAccepted(resumed, "确认后应接纳改写重跑", { action: "rerun", runId, state: "running" });
  await waitStatus(manager, runId, "completed");

  const final = manager.getPersistence().load(runId);
  assert.deepEqual(final?.result, { a: "v1:one", b: "v1:two-edited", c: "v1:three" });
}));

test("缺失会话不退回新会话，且拒绝不会提交重跑", withTempCwd(async (cwd) => {
  const manager = new WorkflowManager({
    cwd,
    persistAgentSessions: true,
    agent: { async run(prompt: string) { return `v1:${prompt}`; } },
  });
  const { runId } = await manager.startInBackground(THREE);
  await waitStatus(manager, runId, "completed");

  const prior = structuredClone(manager.getPersistence().loadCommitted(runId));
  // 旧子会话没有可核验来源：稳定拒绝原因，不是弹确认也不是静默重跑。
  assertRejected(await manager.rerun(runId, {
    promptOverride: {
      callId: `${runId}:1`,
      prompt: "two-edited",
      sessionFile: join(cwd, "missing-session.jsonl"),
    },
  }, async () => true), "BOUNDARY_UNVERIFIABLE");
  assert.deepEqual(manager.getPersistence().loadCommitted(runId), prior, "拒绝不得提交任何东西");
}));

test("子会话文件完整不等于来源可核验", withTempCwd(async (cwd) => {
  // 伪造一份最小子会话文件：一条 user + 一条 assistant。
  const sessionFile = join(cwd, "agent-session.jsonl");
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 1, id: "fork-src", cwd, timestamp: new Date().toISOString() }),
      JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "two" } }),
      JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: "old answer" } }),
    ].join("\n") + "\n",
  );

  const seen: Array<{ prompt: string; forked: boolean }> = [];
  const manager = new WorkflowManager({
    cwd,
    persistAgentSessions: true,
    agent: {
      async run(prompt: string, options?: { sessionFork?: unknown }) {
        seen.push({ prompt, forked: Boolean(options?.sessionFork) });
        return `forked:${prompt}`;
      },
    },
  });
  const { runId } = await manager.startInBackground(THREE);
  await waitStatus(manager, runId, "completed");
  seen.length = 0;

  assertRejected(await manager.rerun(runId, {
    promptOverride: { callId: `${runId}:1`, prompt: "two-edited", sessionFile, branchEntryId: "m1" },
  }, async () => true), "BOUNDARY_UNVERIFIABLE");
  assert.deepEqual(seen, [], "拒绝不得派发任何调用");
}));
