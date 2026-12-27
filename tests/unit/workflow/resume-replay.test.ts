/** replayPolicy：prefix 在第一次未命中处截断；replay-completed 允许同一次扇出窗口跨过缺口。 */
import assert from "node:assert/strict";
import test from "node:test";
import { runWorkflow, type JournalEntry } from "../../../src/workflow/index.js";
import {
  journalReplayAllowed,
  noteJournalMiss,
  resolveReplayPolicy,
  sanitizeReplayPolicy,
  type ReplayState,
} from "../../../src/workflow/dispatch/replay-policy.js";

function fresh(): ReplayState {
  return { firstMiss: Number.POSITIVE_INFINITY, firstEdit: Number.POSITIVE_INFINITY, gaps: [] };
}

test("无法识别的恢复策略按 prefix", () => {
  assert.equal(sanitizeReplayPolicy("nope"), undefined);
  assert.equal(sanitizeReplayPolicy("prefix"), "prefix");
  assert.equal(resolveReplayPolicy(undefined), "prefix");
  assert.equal(resolveReplayPolicy("replay-completed"), "replay-completed");
});

test("同窗口的缺口不挡住兄弟，窗口外和编辑会挡住", () => {
  const window = {};
  const gapped = fresh();
  noteJournalMiss(gapped, "replay-completed", 0, undefined, window);
  assert.equal(journalReplayAllowed(gapped, "replay-completed", 1, window, "frame"), true);
  assert.equal(journalReplayAllowed(gapped, "replay-completed", 2, undefined, "frame"), false);
  assert.equal(journalReplayAllowed(gapped, "prefix", 1, window, "frame"), false);

  const edited = fresh();
  noteJournalMiss(edited, "replay-completed", 0, { hash: "stale" }, window);
  assert.equal(journalReplayAllowed(edited, "replay-completed", 1, window, "frame"), false);
});

const GAP_SCRIPT = `
  export const meta = { name: "gap-replay", description: "gap" };
  const [gap, done] = await parallel([
    () => agent("gap"),
    () => agent("done"),
  ]);
  const after = await agent("after");
  return { gap, done, after };
`;

test("replay-completed 重放同一次 parallel 里已经做完的兄弟，prefix 不会", async () => {
  const journal: JournalEntry[] = [];
  await runWorkflow(GAP_SCRIPT, {
    agent: { async run(prompt: string) { return prompt; } },
    persistLogs: false,
    runId: "gap-replay-run",
    onAgentJournal: (entry) => journal.push(entry),
  });
  const replayJournal = new Map(
    journal.filter((entry) => entry.index !== 0).map((entry) => [`${entry.runId}:${entry.index}`, entry]),
  );

  const prefixLive: string[] = [];
  const prefix = await runWorkflow<{ done: string }>(GAP_SCRIPT, {
    agent: {
      async run(prompt: string) {
        prefixLive.push(prompt);
        return `live:${prompt}`;
      },
    },
    persistLogs: false,
    runId: "gap-replay-run",
    replayJournal,
    replayPolicy: "prefix",
  });
  assert.deepEqual(prefixLive.slice().sort(), ["after", "done", "gap"]);
  assert.equal(prefix.result.done, "live:done");

  const replayLive: string[] = [];
  const replay = await runWorkflow<{ gap: string; done: string; after: string }>(GAP_SCRIPT, {
    agent: {
      async run(prompt: string) {
        replayLive.push(prompt);
        return `live:${prompt}`;
      },
    },
    persistLogs: false,
    runId: "gap-replay-run",
    replayJournal,
    replayPolicy: "replay-completed",
  });
  assert.deepEqual(replayLive.slice().sort(), ["after", "gap"]);
  assert.equal(replay.result.done, "done");
  assert.equal(replay.result.gap, "live:gap");
  assert.equal(replay.result.after, "live:after");
});


