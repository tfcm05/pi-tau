import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLogTail } from "../../../src/workflow/infra/persistence/run-log.js";

test("readLogTail：只取最后 N 行，并说明总共多少行", () => {
  const dir = mkdtempSync(join(tmpdir(), "logtail-"));
  try {
    const path = join(dir, "r.log");
    writeFileSync(path, ["a", "b", "c", "d", "e", ""].join("\n"), "utf8");
    const tail = readLogTail(path, 2);
    assert.match(tail, /日志尾部 2\/5 行/);
    const lines = tail.split("\n");
    assert.deepEqual(lines.slice(1), ["d", "e"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readLogTail：行数多于内容时全给", () => {
  const dir = mkdtempSync(join(tmpdir(), "logtail-"));
  try {
    const path = join(dir, "r.log");
    writeFileSync(path, "only", "utf8");
    const lines = readLogTail(path, 40).split("\n");
    assert.match(lines[0] ?? "", /1\/1 行/);
    assert.deepEqual(lines.slice(1), ["only"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readLogTail：读不到时返回说明而不是抛错", () => {
  const missing = join(tmpdir(), "logtail-does-not-exist.log");
  assert.match(readLogTail(missing, 10), /读日志失败/);
});
