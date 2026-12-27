import assert from "node:assert/strict";
import test from "node:test";

// 反例模型只解释规范的判定边界，不导入生产实现，也不充当实际崩溃耐久性测试。
type Point = { unit: number; member: string };
type Result = Point & { source: number; importedFrom?: string; value: string };
type Cut = { unit: number; by: number; liveMembers?: readonly string[] };

function eligible(entry: Result, execution: number, cuts: readonly Cut[]): boolean {
  const rank = entry.importedFrom ? -1 : entry.source;
  return rank < execution && !cuts.some(({ unit, by, liveMembers }) =>
    rank < by && (entry.unit > unit || (entry.unit === unit && (!liveMembers || liveMembers.includes(entry.member)))),
  );
}

const result = (unit: number, source: number, member = "root"): Result => ({ unit, source, member, value: `${unit}/${source}/${member}` });

test("design I5: a crash after recording a rerun cut cannot revive superseded results", () => {
  const old = result(3, 0);
  const beforeCut = result(1, 0);
  const committedCuts: Cut[] = JSON.parse(JSON.stringify([{ unit: 3, by: 1 }]));
  assert.equal(eligible(old, 2, committedCuts), false, "generation 1 never produced a result");
  assert.equal(eligible(beforeCut, 2, committedCuts), true);
  const replacement = result(3, 2);
  assert.equal(eligible(replacement, 3, committedCuts), true);
  // A newer cut further down the timeline does not release the old cut or forbid the replacement.
  committedCuts.push({ unit: 5, by: 3 });
  assert.equal(eligible(old, 4, committedCuts), false);
  assert.equal(eligible(replacement, 4, committedCuts), true);
  // Moving the cut back later invalidates the true source, even if the replacement was replayed at 4.
  const replayReference = { at: 4, entry: replacement };
  committedCuts.push({ unit: 2, by: 5 });
  assert.equal(eligible(replayReference.entry, 6, committedCuts), false);
  assert.equal(eligible(result(3, 5), 6, committedCuts), true);
});

test("design I5/I10: a branch can replay an imported source without giving it a local generation", () => {
  const imported = { ...result(2, 12), importedFrom: "source-run" };
  const start = [{ unit: 3, by: 0 }];
  assert.equal(eligible(imported, 0, start), true, "source generation 12 predates local generation 0 for eligibility");
  assert.equal(eligible(imported, 1, [...start, { unit: 2, by: 1 }]), false);
  assert.deepEqual([imported.importedFrom, imported.source], ["source-run", 12]);
  assert.equal(eligible(result(2, 1), 2, [...start, { unit: 2, by: 1 }]), true);
});

test("design I5: a nested target widens to its root unit; a verified gap may spare only independent siblings", () => {
  const sibling = result(2, 0, "sibling");
  const nested = result(2, 0, "frame/a/0");
  const serial = result(3, 0);
  const explicit = [{ unit: nested.unit, by: 1 }];
  assert.deepEqual([nested, sibling, serial].map((entry) => eligible(entry, 2, explicit)), [false, false, false]);
  const window = [{ unit: 2, by: 1, liveMembers: ["missing"] }];
  assert.deepEqual([result(2, 0, "missing"), sibling, serial].map((entry) => eligible(entry, 2, window)), [false, true, false]);
});

type Identity = { seq: number; token: string };
const matches = (a: Identity, b: Identity) => a.seq === b.seq && a.token === b.token;

test("design I2/I12: all interleavings respect the commit precondition, not a cached check", () => {
  const old = { seq: 0, token: "previous" };
  const next = { seq: 1, token: "current" };
  for (const takeOverAfterStep of [0, 1, 2]) {
    let owner = old;
    // Three checkpoints: before check, between check and commit, and after commit.
    if (takeOverAfterStep === 0) owner = next;
    const preview = matches(owner, old);
    if (takeOverAfterStep === 1) owner = next;
    const committed = matches(owner, old);
    if (takeOverAfterStep === 2) owner = next;
    assert.equal(committed, takeOverAfterStep === 2);
    if (takeOverAfterStep === 1) assert.equal(preview, true, "prechecking cannot authorize commit");
    assert.equal(matches(owner, old), false, "a late release cannot match the successor");
  }
});

type Wait = { state: "detached" | "running" | "aborted"; seq: number; waitId?: string; attempts: number };
function wake(record: Wait, expected: Wait, evidence: "safe" | "unknown"): Wait {
  if (record.state !== "detached" || record.seq !== expected.seq || record.waitId !== expected.waitId ||
      !record.waitId || record.attempts <= 0 || evidence !== "safe") return record;
  return { state: "running", seq: record.seq + 1, attempts: record.attempts - 1 };
}

test("design I6/I15: waiting identity, safe evidence and budget are all required to win a wake", () => {
  const waiting: Wait = { state: "detached", seq: 7, waitId: "quota-2", attempts: 1 };
  for (const current of [
    { ...waiting, state: "aborted" as const, waitId: undefined },
    { ...waiting, seq: 8 }, { ...waiting, waitId: "quota-3" }, { ...waiting, attempts: 0 },
  ]) assert.equal(wake(current, waiting, "safe"), current);
  assert.equal(wake(waiting, waiting, "unknown"), waiting);
  const winner = wake(waiting, waiting, "safe");
  assert.deepEqual(winner, { state: "running", seq: 8, attempts: 0 });
  assert.equal(wake(winner, waiting, "safe"), winner, "a second wake cannot start another execution");
});

test("design I4/I14: success and Store use one visible commit even if publication is interrupted", () => {
  const payload = { result: "new", delta: { key: 2 } };
  for (const crashAt of ["gate", "staging", "commit", "publish", "after"] as const) {
    const gatePassed = crashAt !== "gate";
    const written = gatePassed && crashAt !== "staging" ? payload : undefined;
    const indexed = Boolean(written) && crashAt !== "commit";
    const committed = indexed ? written : undefined;
    const storeValue = committed?.delta.key ?? 1;
    const published = indexed && crashAt === "after";
    assert.equal(storeValue, crashAt === "publish" || crashAt === "after" ? 2 : 1);
    assert.equal(committed?.result === "new", storeValue === 2);
    assert.ok(!published || committed, "no result publication before commit");
    if (crashAt === "publish") assert.equal(committed, payload, "unacknowledged commit is still reusable");
  }
});
