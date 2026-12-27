import assert from "node:assert/strict";
import test from "node:test";
import type { AgentDefinition, AgentRegistry } from "../../../src/workflow/agents/registry.js";
import { SharedStore } from "../../../src/workflow/infra/runtime/shared-store.js";
import { runWorkflow } from "../../../src/workflow/index.js";
import type { AgentRunOptionsLike } from "../../helpers/agent-opts.js";
import { probeTool } from "../../helpers/agent-opts.js";

// ─── SharedStore unit tests ───────────────────────────────────────────────────

test("SharedStore.put / get / has basics", () => {
  const store = new SharedStore();
  assert.equal(store.has("x"), false);
  assert.equal(store.get("x"), undefined);
  store.put("x", 42);
  assert.equal(store.has("x"), true);
  assert.equal(store.get("x"), 42);
});

test("SharedStore.snapshot returns deep copy", () => {
  const store = new SharedStore();
  store.put("obj", { nested: 1 });
  const snap = store.snapshot();
  (snap.obj as { nested: number }).nested = 999;
  assert.deepEqual(store.get("obj"), { nested: 1 }, "mutation of snapshot must not affect the store");
});

test("attempt reads its own staged writes but siblings and the script only see committed data", () => {
  const store = new SharedStore();
  store.put("k", "old");
  const writer = store.beginAttempt();
  writer.put("k", "new");
  writer.put("uncommitted", 1);
  assert.deepEqual(writer.read("k"), { found: true, value: "new" });
  const sibling = store.beginAttempt();
  assert.deepEqual(sibling.read("uncommitted"), { found: false, value: undefined });
  assert.deepEqual(store.snapshot(), { k: "old" });
  const commit = writer.prepare();
  assert.deepEqual(store.snapshot(), { k: "old" });
  commit.publish();
  assert.deepEqual(store.snapshot(), { k: "new", uncommitted: 1 });
  assert.throws(() => sibling.prepare(), { code: "STORE_CONFLICT" });
});

test("same-key changes conflict even when the values are equal; disjoint writers merge", () => {
  const store = new SharedStore();
  store.put("k", "same");
  const first = store.beginAttempt();
  const second = store.beginAttempt();
  const disjoint = store.beginAttempt();
  first.put("k", "same");
  second.put("k", 2);
  disjoint.put("other", 3);
  first.prepare().publish();
  disjoint.prepare().publish();
  assert.throws(() => second.prepare(), { code: "STORE_CONFLICT" });
  assert.deepEqual(store.snapshot(), { k: "same", other: 3 });
});

test("abandoning an attempt needs no rollback and seals retained tool access", () => {
  const store = new SharedStore();
  const attempt = store.beginAttempt();
  attempt.put("transient", 1);
  attempt.close();
  assert.deepEqual(store.snapshot(), {});
  assert.throws(() => attempt.put("late", 2), /closed/);
  assert.throws(() => attempt.prepare(), /closed/);
});

test("replay tests read/write preconditions and never reapplies the same projection", () => {
  const live = new SharedStore();
  live.put("input", 10);
  const call = live.beginAttempt();
  assert.equal(call.read("input").value, 10);
  call.put("output", 20);
  const { storeBefore, storeDelta } = call.prepare();
  const rebuilt = new SharedStore();
  rebuilt.put("input", 11);
  assert.equal(rebuilt.replay("call:0", storeBefore, storeDelta), false);
  assert.equal(rebuilt.has("output"), false);
  rebuilt.put("input", 10);
  assert.equal(rebuilt.replay("call:0", storeBefore, storeDelta), true);
  assert.equal(rebuilt.get("output"), 20);
  rebuilt.put("output", 40);
  assert.equal(rebuilt.replay("call:0", storeBefore, storeDelta), true);
  assert.equal(rebuilt.get("output"), 40);
});


test("live commit and replay both check every observed key, including a read-only or absent key", () => {
  const store = new SharedStore();
  store.put("left", 1);
  const a = store.beginAttempt();
  assert.equal(a.read("left").value, 1);
  assert.equal(a.read("right").found, false);
  a.put("derived", 1);
  const b = store.beginAttempt();
  b.put("right", null);
  b.prepare().publish();
  assert.throws(() => a.prepare(), { code: "STORE_CONFLICT", retryable: false });
  assert.equal(store.has("derived"), false);
  const current = store.beginAttempt();
  current.read("left");
  current.read("right");
  const { storeBefore, storeDelta } = current.prepare();
  const divergent = new SharedStore();
  divergent.put("left", 1);
  assert.equal(divergent.replay("call:0", storeBefore, storeDelta), false, "present JSON null is not absence");
});

test("disposal clears committed data and per-execution replay identities", () => {
  const store = new SharedStore();
  assert.equal(store.replay("call:0", { x: null }, { x: 1 }), true);
  store.dispose();
  assert.deepEqual(store.snapshot(), {});
  assert.equal(store.replay("call:0", { x: null }, { x: 2 }), true);
  assert.equal(store.get("x"), 2);
});

// ─── Cross-run isolation ──────────────────────────────────────────────────────

test("each runWorkflow call gets an isolated SharedStore: run 2 does not see run 1's writes", async () => {
  const readsByRun: Record<string, boolean> = {};

  const agent = {
    async run(
      prompt: string,
      opts?: AgentRunOptionsLike,
    ) {
      if (prompt === "put") {
        await probeTool(opts, "store_put")?.execute("", { key: "shared_key", value: "run1" });
        return "wrote";
      }
      // prompt === "get"
      const res = (await probeTool(opts, "store_get")?.execute("", { key: "shared_key" })) as {
        details?: { found?: boolean };
      };
      readsByRun[prompt] = res?.details?.found ?? false;
      return "read";
    },
  };

  const putScript = `
    export const meta = { name: "isolation-put", description: "writes to the store" };
    return await agent("put", {});
  `;
  const getScript = `
    export const meta = { name: "isolation-get", description: "reads from the store" };
    return await agent("get", {});
  `;

  // Run 1 writes "shared_key" into its own store.
  await runWorkflow(putScript, { agent, cwd: process.cwd() });
  // Run 2 is a brand new runWorkflow call (fresh SharedStore) and must NOT see it.
  await runWorkflow(getScript, { agent, cwd: process.cwd() });

  assert.equal(readsByRun.get, false, "a second, independent runWorkflow call must not see run 1's store writes");
});

test("store_put/store_get are injected as systemTools even under a restrictive agentType tools allowlist", async () => {
  let observedToolNames: string[] | undefined;
  let observedSystemToolNames: string[] | undefined;

  const agent = {
    async run(_prompt: string, opts?: AgentRunOptionsLike) {
      observedToolNames = opts?.toolNames;
      observedSystemToolNames = opts?.systemTools?.map((t) => t.name);
      return "ok";
    },
  };

  // A restrictive agentType allowlist that does NOT mention store_put/store_get.
  const restrictiveDef: AgentDefinition = {
    name: "read-only-auditor",
    tools: ["read_file"], // deliberately narrow — should never include store tools
    prompt: "You audit code read-only.",
    source: "project",
  };
  const agentRegistry: AgentRegistry = new Map([["read-only-auditor", restrictiveDef]]);

  const script = `
    export const meta = { name: "allowlist-bypass-test", description: "allowlist bypass test" };
    return await agent("audit", { agentType: "read-only-auditor" });
  `;

  await runWorkflow(script, { agent, cwd: process.cwd(), agentRegistry });

  // The allowlist passed through to the coding-tool filter is indeed restrictive...
  assert.deepEqual(observedToolNames, ["read_file"], "agentType.tools allowlist must reach the agent runner");
  // ...but store_put/store_get are still present via systemTools, which bypass
  // the allowlist filter entirely (this is the headline feature of SharedStore).
  assert.ok(observedSystemToolNames?.includes("store_put"), "store_put must be injected despite the allowlist");
  assert.ok(observedSystemToolNames?.includes("store_get"), "store_get must be injected despite the allowlist");
});

// ─── Nested workflow() delta-collision regression (defect 1) ────────────────

test("nested workflow() concurrent with its parent does not collide on shared-store deltas", async () => {
  // Regression test for the delta-key-collision bug: a nested workflow() call
  // restarts its own callSeq at 0 while sharing the parent's SharedStore. If
  // agentDeltas were keyed by bare callIndex, a parent agent and a
  // concurrently-running nested-run agent could both land on callIndex 0 and
  // steal/overwrite each other's journaled delta. Both writes must survive.
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];

  const agent = {
    async run(
      prompt: string,
      opts?: AgentRunOptionsLike,
    ) {
      if (prompt.startsWith("put:")) {
        const [, key, val] = prompt.split(":");
        await probeTool(opts, "store_put")?.execute("", { key, value: val });
        return `wrote ${key}`;
      }
      if (prompt.startsWith("get:")) {
        const [, key] = prompt.split(":");
        const res = (await probeTool(opts, "store_get")?.execute("", { key })) as {
          details?: { value?: unknown; found?: boolean };
        };
        return { key, found: res?.details?.found, value: res?.details?.value };
      }
      return "ok";
    },
  };

  // Outer script: kicks off a nested workflow() concurrently with its own
  // parent-level agent() call, both writing to the shared store at the same
  // (per-run) callIndex 0. Then reads both keys back.
  const outerScript = `
    export const meta = { name: "nested-collision-outer", description: "outer" };
    const [, parentResult] = await Promise.all([
      workflow(\`
        export const meta = { name: "nested-collision-inner", description: "inner" };
        return await agent("put:nestedKey:fromNested", {});
      \`, {}),
      agent("put:parentKey:fromParent", {}),
    ]);
    const gotParent = await agent("get:parentKey");
    const gotNested = await agent("get:nestedKey");
    return { parentResult, gotParent, gotNested };
  `;

  const result = await runWorkflow<{
    gotParent: { key: string; found: boolean; value: unknown };
    gotNested: { key: string; found: boolean; value: unknown };
  }>(outerScript, {
    agent,
    cwd: process.cwd(),
    onAgentJournal: (e) => journal.push(e),
  });

  // Both the parent-run write and the nested-run write must be independently
  // visible — neither delta was stolen/overwritten by the other despite both
  // originating from callIndex 0 in their respective runs.
  assert.equal(result.result.gotParent.found, true, "parent's write must survive");
  assert.equal(result.result.gotParent.value, "fromParent");
  assert.equal(result.result.gotNested.found, true, "nested run's write must survive");
  assert.equal(result.result.gotNested.value, "fromNested");

  // At the journal level: there must be two distinct non-empty storeDelta
  // entries (one per run) rather than one clobbering the other down to a
  // single surviving key.
  const nonEmptyDeltas = journal.filter((e) => Object.keys(e.storeDelta ?? {}).length > 0);
  const allDeltaKeys = nonEmptyDeltas.flatMap((e) => Object.keys(e.storeDelta ?? {}));
  assert.ok(allDeltaKeys.includes("parentKey"), "journal must contain a delta for parentKey");
  assert.ok(allDeltaKeys.includes("nestedKey"), "journal must contain a delta for nestedKey");
});

// ─── Nested workflow() journal-index collision (resume) ──────────────────────

/** Agent runner that counts real invocations and echoes a per-call result. */
function countingRunnerFor(calls: { count: number }) {
  return {
    async run(prompt: string) {
      calls.count++;
      return `ran:${prompt}`;
    },
  };
}

const nestedResumeScript = `
  export const meta = { name: "nested-resume-outer", description: "outer" };
  const inner = await workflow(\`
    export const meta = { name: "nested-resume-inner", description: "inner" };
    const x = await agent("inner-call", {});
    return x;
  \`, {});
  const outer = await agent("outer-call", {});
  return { inner, outer };
`;

test("resume after nested workflow(): parent and child journal entries cache-hit independently despite both indexing at 0", async () => {
  // Regression test for the journal-index-collision bug: a nested workflow()
  // call restarts its own callSeq at 0, so its journal entry's `index` equals
  // the parent's own callIndex-0 entry. Before namespacing, the manager's
  // per-index journal map meant whichever entry was recorded LAST clobbered
  // the other, so a resume could never cache-hit both frames — often it could
  // not correctly cache-hit either, since the hash of the surviving entry
  // would only match one of the two calls.
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];
  const firstCalls = { count: 0 };
  const first = await runWorkflow<{ inner: string; outer: string }>(nestedResumeScript, {
    agent: countingRunnerFor(firstCalls),
    persistLogs: false,
    runId: "nested-resume-run",
    onAgentJournal: (e) => journal.push(e),
  });
  assert.equal(firstCalls.count, 2, "one live call for the child, one for the parent");
  assert.equal(journal.length, 2);
  // Both entries share callIndex 0 (each frame's own callSeq restarts at 0)
  // but must carry DISTINCT runId — that's what makes them distinguishable.
  assert.deepEqual(journal.map((e) => e.index).sort(), [0, 0]);
  const runIds = new Set(journal.map((e) => e.runId));
  assert.equal(runIds.size, 2, "the parent's and child's entries must carry distinct runId");

  const replayJournal = new Map(journal.map((e) => [`${e.runId}:${e.index}`, e] as const));
  const secondCalls = { count: 0 };
  const second = await runWorkflow<{ inner: string; outer: string }>(nestedResumeScript, {
    agent: countingRunnerFor(secondCalls),
    persistLogs: false,
    runId: "nested-resume-run",
    replayJournal,
  });
  assert.equal(secondCalls.count, 0, "both the parent's AND the child's calls must cache-hit — neither re-runs live");
  // JSON-compare (not assert.deepEqual): the two runs execute in separate vm
  // realms, so their plain-object results have different (but structurally
  // identical) prototypes — deepStrictEqual would spuriously fail on that.
  assert.equal(JSON.stringify(second.result), JSON.stringify(first.result));
});

const prefixNestedScript = (aPrompt: string) => `
  export const meta = { name: "prefix-nested-outer", description: "outer" };
  const a = await agent(${JSON.stringify(aPrompt)}, {});
  const inner = await workflow(\`
    export const meta = { name: "prefix-nested-inner", description: "inner" };
    const x = await agent("inner-call", {});
    return x;
  \`, {});
  return { a, inner };
`;

test("resume: an upstream parent-call miss cuts the nested child off from the journal (child re-runs live)", async () => {
  // Regression test for a correctness gap introduced by namespacing the
  // journal: propagating replayJournal into a nested workflow() call is only
  // safe while the PARENT's own longest-unchanged-prefix is still intact.
  // SharedStore content is not part of any call's hash — a cached child
  // result was computed against whatever the store held when it originally
  // ran, which depended on the (now-edited) upstream parent call's live
  // output. If the parent's agent('A') call misses and re-runs live, a stale
  // cached child result must NOT be wholesale-replayed just because the
  // child's own hash still matches; the child must run fully live too.
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];
  const firstCalls = { count: 0 };
  await runWorkflow<{ a: string; inner: string }>(prefixNestedScript("A-v1"), {
    agent: countingRunnerFor(firstCalls),
    persistLogs: false,
    runId: "prefix-nested-run",
    onAgentJournal: (e) => journal.push(e),
  });
  assert.equal(firstCalls.count, 2, "one live call for the parent's agent('A'), one for the nested child");

  const replayJournal = new Map(journal.map((e) => [`${e.runId}:${e.index}`, e] as const));

  // Edit ONLY the parent's agent('A-v1') call to 'A-v2'. The child script is
  // byte-identical, so the child's own callHash still matches its journaled
  // entry — the only thing that changed is upstream of it.
  const editedCalls = { count: 0 };
  const edited = await runWorkflow<{ a: string; inner: string }>(prefixNestedScript("A-v2"), {
    agent: countingRunnerFor(editedCalls),
    persistLogs: false,
    runId: "prefix-nested-run",
    replayJournal,
  });
  assert.equal(editedCalls.count, 2, "both the edited parent call AND the downstream child call must re-run live");
  assert.equal(edited.result.a, "ran:A-v2", "the parent call reflects the edit");
  assert.equal(edited.result.inner, "ran:inner-call", "the child re-ran live rather than replaying a stale cache hit");
});

test("resume: nested child still cache-hits when nothing upstream of it changed (positive control)", async () => {
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];
  const firstCalls = { count: 0 };
  const first = await runWorkflow<{ a: string; inner: string }>(prefixNestedScript("A-v1"), {
    agent: countingRunnerFor(firstCalls),
    persistLogs: false,
    runId: "prefix-nested-stable-run",
    onAgentJournal: (e) => journal.push(e),
  });
  assert.equal(firstCalls.count, 2);

  const replayJournal = new Map(journal.map((e) => [`${e.runId}:${e.index}`, e] as const));
  const secondCalls = { count: 0 };
  const second = await runWorkflow<{ a: string; inner: string }>(prefixNestedScript("A-v1"), {
    agent: countingRunnerFor(secondCalls),
    persistLogs: false,
    runId: "prefix-nested-stable-run",
    replayJournal,
  });
  assert.equal(secondCalls.count, 0, "nothing changed upstream — both parent and child cache-hit, no live re-run");
  assert.equal(JSON.stringify(second.result), JSON.stringify(first.result));
});

// ─── Retry-attempt store-delta isolation ──────────────────────────────────────

test("a failed retry attempt's store writes are rolled back: absent from the recorded delta and from the live store", async () => {
  // Regression test: all attempts of one agent() call share the same
  // SharedStore deltaKey. A failed first attempt that writes to the store
  // before throwing must not leave that write visible to the rest of the live
  // run, and must not merge into the delta recorded for the eventual
  // successful attempt. The failed and successful attempts deliberately write
  // DIFFERENT keys ("poisonedOnly" vs "shared") — if they wrote the same key,
  // the successful attempt's write would naturally overwrite the failed one's
  // in both the live map and the delta, masking the leak entirely.
  let callAttempts = 0;
  const agent = {
    async run(
      prompt: string,
      opts?: AgentRunOptionsLike,
    ) {
      if (prompt === "call") {
        callAttempts++;
        if (callAttempts === 1) {
          await probeTool(opts, "store_put")?.execute("", { key: "poisonedOnly", value: "should-never-survive" });
          throw new Error("transient failure");
        }
        await probeTool(opts, "store_put")?.execute("", { key: "shared", value: "good" });
        return "call-done";
      }
      // "check": read the live store from a SEPARATE, later agent() call —
      // proves the failed attempt's write is gone from the LIVE store, not
      // merely absent from the journaled delta.
      const found = (await probeTool(opts, "store_get")?.execute("", {
          key: "poisonedOnly",
        })) as { details?: { found?: boolean } };
      return found?.details?.found;
    },
  };
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];
  const script = `export const meta = { name: 'retry-isolation', description: 'retry isolation' }
  const r = await agent('call', {})
  const check = await agent('check', {})
  return { r, check }`;
  const result = await runWorkflow<{ r: string; check: boolean }>(script, {
    agent,
    agentRetries: 1,
    persistLogs: false,
    onAgentJournal: (e) => journal.push(e),
  });

  assert.equal(callAttempts, 2, "first attempt fails, the retried second attempt succeeds");
  assert.equal(result.result.r, "call-done");
  assert.equal(
    result.result.check,
    false,
    "the live store must NOT contain the failed attempt's key — it must be rolled back, not merely left uncommitted",
  );
  const callEntry = journal.find((e) => e.result === "call-done");
  assert.deepEqual(
    callEntry?.storeDelta,
    { shared: "good" },
    "the recorded delta must reflect only the successful attempt, not the failed one's poisoned key",
  );
});

test("a failed retry attempt's rolled-back write matches what resume replay reconstructs", async () => {
  // The live run and a later resume's replay must agree exactly: replaying
  // the journal must additively reconstruct the SAME store state the live
  // run ended up with — not a state polluted by a discarded failed attempt.
  let callAttempts = 0;
  const agent = {
    async run(
      prompt: string,
      opts?: AgentRunOptionsLike,
    ) {
      if (prompt === "call") {
        callAttempts++;
        if (callAttempts === 1) {
          await probeTool(opts, "store_put")?.execute("", { key: "poisonedOnly", value: "should-never-survive" });
          throw new Error("transient failure");
        }
        await probeTool(opts, "store_put")?.execute("", { key: "shared", value: "good" });
        return "call-done";
      }
      const found = (await probeTool(opts, "store_get")?.execute("", {
          key: "poisonedOnly",
        })) as { details?: { found?: boolean } };
      return found?.details?.found;
    },
  };
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];
  const script = `export const meta = { name: 'retry-isolation-resume', description: 'retry isolation resume' }
  const r = await agent('call', {})
  const check = await agent('check', {})
  return { r, check }`;
  await runWorkflow(script, {
    agent,
    agentRetries: 1,
    persistLogs: false,
    runId: "retry-isolation-resume-run",
    onAgentJournal: (e) => journal.push(e),
  });

  // Resume: replay everything from the journal (no live calls at all), and
  // verify the "check" call's cached result — captured against the LIVE
  // store during the original run — shows the poisoned key was never present.
  const replayJournal = new Map(journal.map((e) => [`${e.runId}:${e.index}`, e] as const));
  let liveCallsOnResume = 0;
  const second = await runWorkflow<{ r: string; check: boolean }>(script, {
    agent: {
      async run() {
        liveCallsOnResume++;
        return "should-not-run";
      },
    },
    persistLogs: false,
    runId: "retry-isolation-resume-run",
    replayJournal,
  });
  assert.equal(liveCallsOnResume, 0, "fully cached — resume must not re-run anything live");
  assert.equal(
    second.result.check,
    false,
    "replay must reconstruct the same rolled-back state as the live run (the poisoned key stays absent)",
  );
});

// ─── Resume under fan-out (integration) ──────────────────────────────────────

test("resume replays parallel-agent deltas additively so no writes are lost", async () => {
  // Two parallel agents, each writing a distinct key to the shared store.
  // After the first run journals both results, we resume and verify the store
  // presents both keys to any live agents that follow.
  const journal: import("../../../src/workflow/index.js").JournalEntry[] = [];

  // Agent that either writes to the store (put agent) or reads from it (check agent).
  const writeCalls: Record<string, string> = {};
  const agent = {
    async run(
      prompt: string,
      opts?: AgentRunOptionsLike,
    ) {
      if (prompt.startsWith("put:")) {
        const [, key, val] = prompt.split(":");
        await probeTool(opts, "store_put")?.execute("", { key, value: val });
        return `wrote ${key}`;
      }
      if (prompt.startsWith("get:")) {
        const [, key] = prompt.split(":");
        const res = (await probeTool(opts, "store_get")?.execute("", { key })) as {
          details?: { value?: unknown; found?: boolean };
        };
        writeCalls[key] = String(res?.details?.value ?? "MISSING");
        return `got ${key}:${writeCalls[key]}`;
      }
      return "ok";
    },
  };

  // Script: two parallel puts, then one sequential get that should see both.
  const script = `
    export const meta = { name: "fan-out-resume-test", description: "fan-out resume test" };
    await Promise.all([
      agent("put:alpha:hello"),
      agent("put:beta:world"),
    ]);
    await agent("get:alpha");
    await agent("get:beta");
    return "done";
  `;

  // First run — journal all entries.
  await runWorkflow(script, {
    agent,
    cwd: process.cwd(),
    runId: "fan-out-resume-run",
    onAgentJournal: (e) => journal.push(e),
  });

  // Verify first run saw both values.
  assert.equal(writeCalls.alpha, "hello", "first run: alpha must be readable");
  assert.equal(writeCalls.beta, "world", "first run: beta must be readable");

  // Reset read results so we can tell if the resume re-reads correctly.
  delete writeCalls.alpha;
  delete writeCalls.beta;

  // Replay only the put agents from the journal — their deltas rebuild the store.
  // The get agents are intentionally absent so they run live against the rebuilt store,
  // which is how we verify the delta replay correctness.
  const replayJournal = new Map(
    journal.filter((e) => Object.keys(e.storeDelta ?? {}).length > 0).map((e) => [`${e.runId}:${e.index}`, e] as const),
  );
  await runWorkflow(script, {
    agent,
    cwd: process.cwd(),
    runId: "fan-out-resume-run",
    replayJournal,
    onAgentJournal: () => {},
  });

  // The get agents ran live against a store rebuilt from deltas.
  assert.equal(writeCalls.alpha, "hello", "resume: alpha delta must survive replay");
  assert.equal(writeCalls.beta, "world", "resume: beta delta must survive replay");
});

test("checkpoint data and tool values do not alias committed Store values", () => {
  const store = new SharedStore();
  const attempt = store.beginAttempt();
  const original = { n: 1 };
  attempt.put("__proto__", original);
  original.n = 99;
  const commit = attempt.prepare();
  commit.publish();
  const value = commit.storeDelta["__proto__"] as { n: number };
  value.n = 42;
  assert.deepEqual(store.get("__proto__"), { n: 1 });
});
