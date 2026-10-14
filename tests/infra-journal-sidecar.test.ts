/**
 * journal 侧文件单测：追加式 `<runId>.journal.jsonl` 的读写、崩溃容忍、完整度判定，
 * 以及恢复期的缺失告警（src/infra/persistence/journal.ts、src/manager/journal-recovery.ts）。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPersistenceFs, resolvePersistenceFs } from "../src/infra/persistence/fs.js";
import {
  appendJournalEntries,
  deleteJournalSidecar,
  journalAppendFailureMessage,
  journalRunCoverage,
  journalSidecarPath,
  JOURNAL_RECORD_VERSION,
  readJournalSidecar,
  type PersistedJournalEntry,
} from "../src/infra/persistence/journal.js";
import { journalSidecarWarning, recoverJournal } from "../src/manager/journal-recovery.js";

const fs = defaultPersistenceFs();

/** 每个用例一个临时 runsDir：侧文件是真文件，不能拿内存桩糊过去。 */
function withRunsDir(run: (runsDir: string) => void): void {
  const runsDir = mkdtempSync(join(tmpdir(), "pi-dwf-journal-"));
  try {
    run(runsDir);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
}

function entry(index: number, result: unknown, extra: Partial<PersistedJournalEntry> = {}): PersistedJournalEntry {
  return { index, hash: `h${index}`, result, v: JOURNAL_RECORD_VERSION, ...extra };
}

/** 直接写原始行，用来构造读路径要容忍的脏文件。 */
function writeRawSidecar(runsDir: string, runId: string, text: string): void {
  fs.writeFileSync(journalSidecarPath(runsDir, runId), text, "utf-8");
}

test("appendJournalEntries 写入的行能原样读回，并盖上记录版本", () => {
  withRunsDir((runsDir) => {
    const ok = appendJournalEntries(fs, runsDir, "run1", [
      entry(0, "first"),
      entry(1, { deep: { value: 2 } }, { storeDelta: { k: "v" }, model: "glm", runId: "child" }),
    ]);
    assert.equal(ok, true);
    assert.deepEqual(readJournalSidecar(fs, runsDir, "run1"), [
      entry(0, "first"),
      entry(1, { deep: { value: 2 } }, { storeDelta: { k: "v" }, model: "glm", runId: "child" }),
    ]);
  });
});

test("崩溃留下的半行被跳过，不连累其余行", () => {
  withRunsDir((runsDir) => {
    appendJournalEntries(fs, runsDir, "run2", [entry(0, "a"), entry(1, "b")]);
    fs.appendFileSync(journalSidecarPath(runsDir, "run2"), '{"i":2,"h"'); // 写一半就断电
    const read = readJournalSidecar(fs, runsDir, "run2");
    assert.deepEqual(
      read?.map((e) => e.index),
      [0, 1],
      "只丢那一行，不是整个文件",
    );
  });
});

test("同一 (runId,index) 后写的行胜出（重跑覆盖旧记录）", () => {
  withRunsDir((runsDir) => {
    appendJournalEntries(fs, runsDir, "run3", [entry(0, "stale")]);
    appendJournalEntries(fs, runsDir, "run3", [entry(0, "fresh")]);
    const read = readJournalSidecar(fs, runsDir, "run3");
    assert.equal(read?.length, 1);
    assert.equal(read?.[0]?.result, "fresh");
  });
});

test("无版本或版本不符的行被跳过，不计入恢复", () => {
  withRunsDir((runsDir) => {
    writeRawSidecar(
      runsDir,
      "run4",
      '{"i":0,"h":"h0","r":"no-version"}\n' + `{"v":${JOURNAL_RECORD_VERSION + 1},"i":1,"h":"h1","r":"wrong-version"}\n`,
    );
    const read = readJournalSidecar(fs, runsDir, "run4");
    assert.deepEqual(read, [], "两行都不可信，一条也不恢复");
    assert.equal(journalRunCoverage(read, 2).status, "partial", "哨兵要 2 条而一条都没有 → partial");
  });
});

test("侧文件缺失时，计数哨兵是唯一的报警依据", () => {
  withRunsDir((runsDir) => {
    assert.equal(readJournalSidecar(fs, runsDir, "missing"), null, "没有文件就是 null，不是空集合");
    const noFile = journalRunCoverage(null, 3);
    assert.deepEqual(noFile, { status: "partial", expected: 3, covered: 0 });
    assert.deepEqual(
      journalRunCoverage(null, 0),
      { status: "complete", expected: 0, covered: 0 },
      "从没记过 journal 的运行不该被误报",
    );
    assert.deepEqual(
      journalRunCoverage(null, undefined),
      { status: "complete", expected: 0, covered: 0 },
      "没有哨兵的运行同样不该被误报",
    );
  });
});

test("侧文件缺条目时，恢复告警把缺的数量与后果说出来", () => {
  const recovered = recoverJournal({
    runId: "run7",
    sidecarEntries: [entry(0, "a"), entry(1, "b")],
    sidecarPath: "/tmp/run7.journal.jsonl",
    sidecarCount: 5,
  });
  assert.equal(recovered.status, "partial");
  assert.deepEqual(
    recovered.entries.map((e) => e.index),
    [0, 1],
  );
  assert.match(recovered.warning ?? "", /only 2 of 5 record\(s\) recovered/);
  assert.match(recovered.warning ?? "", /3 agent\(s\) will run again/, "要说清后果是哪几个会重跑");

  assert.match(
    journalSidecarWarning({ runId: "r", sidecarPath: "/tmp/r.journal.jsonl", expected: 4, covered: 0 }),
    /missing or unreadable, so 4 journal record\(s\) are unavailable/,
  );
});

test("侧文件完整时恢复无告警", () => {
  const recovered = recoverJournal({
    runId: "run6",
    sidecarEntries: [entry(0, "a"), entry(1, "b", { runId: "child" })],
    sidecarPath: "/tmp/run6.journal.jsonl",
    sidecarCount: 2,
  });
  assert.equal(recovered.status, "complete");
  assert.equal(recovered.warning, null);
  assert.deepEqual(
    recovered.entries.map((e) => e.index),
    [0, 1],
  );
});

test("deleteJournalSidecar 幂等，且侧文件不会比主文件活得久", () => {
  withRunsDir((runsDir) => {
    appendJournalEntries(fs, runsDir, "run8", [entry(0, "a")]);
    assert.equal(deleteJournalSidecar(fs, runsDir, "run8"), true);
    assert.equal(readJournalSidecar(fs, runsDir, "run8"), null);
    assert.equal(deleteJournalSidecar(fs, runsDir, "run8"), false, "第二次没东西可删");
  });
});

test("appendJournalEntries 失败返回 false 且不抛错", () => {
  withRunsDir((runsDir) => {
    const failingFs = resolvePersistenceFs({
      appendFileSync: () => {
        throw new Error("ENOSPC");
      },
    });
    const ok = appendJournalEntries(failingFs, runsDir, "run-fail", [entry(0, "x")]);
    assert.equal(ok, false);
    assert.equal(readJournalSidecar(fs, runsDir, "run-fail"), null, "失败时不应留下半成品（抛在 append 前）");
  });
});

test("journalAppendFailureMessage 说明 complete 才免重花", () => {
  const msg = journalAppendFailureMessage("abc", "/tmp/abc.journal.jsonl");
  assert.match(msg, /journal sidecar write failed for run abc/);
  assert.match(msg, /\/tmp\/abc\.journal\.jsonl/);
  assert.match(msg, /journalStatus is complete/);
});
