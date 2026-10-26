import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync, symlinkSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { findOrphanCapsuleIds, listCapsuleFiles } from "../src/sealed-tool-policy/capsule.js";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "dw-cap-"));
}

function writeCap(dir: string, id: string, body?: unknown): void {
  const payload =
    body ??
    ({
      v: 1,
      capsuleId: id,
      planRef: { planId: "p", rev: 1, path: "x", contentSha256: "a".repeat(64) },
      script: { savedName: "s", scriptRev: 1, scriptSha256: "b".repeat(64), template: "plan" },
      budget: {},
      policies: [{ taskKey: "t", bash: "deny", net: "deny", roots: { read: [], write: [] } }],
      issuedAt: new Date().toISOString(),
      issuer: "user-approve",
    } as const);
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(payload, null, 2));
}

test("lists referenced vs orphan; corrupt counted; no throw", () => {
  const dir = scratch();
  try {
    const refId = randomUUID();
    const orphanId = randomUUID();
    writeCap(dir, refId);
    writeCap(dir, orphanId);
    writeFileSync(join(dir, `${randomUUID()}.json`), "{not-json");

    const report = findOrphanCapsuleIds({
      capsulesDir: dir,
      recentRuns: [{ args: { capsuleId: refId } }],
    });
    assert.equal(report.referenced.has(refId.toLowerCase()), true);
    assert.ok(report.orphans.includes(orphanId.toLowerCase()));
    assert.equal(report.orphans.includes(refId.toLowerCase()), false);
    assert.ok(report.corrupt >= 1);
    assert.ok(report.rows.length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips non-UUID names, subdirs, and symlinks", () => {
  const dir = scratch();
  try {
    writeFileSync(join(dir, "not-a-uuid.json"), "{}");
    mkdirSync(join(dir, "subdir"));
    const nestedId = randomUUID();
    writeFileSync(join(dir, "subdir", `${nestedId}.json`), "{}");
    const realId = randomUUID();
    writeCap(dir, realId);
    const linkId = randomUUID();
    try {
      symlinkSync(join(dir, `${realId}.json`), join(dir, `${linkId}.json`));
    } catch {
      /* optional */
    }
    const rows = listCapsuleFiles(dir);
    assert.ok(rows.some((r) => r.id === realId.toLowerCase()));
    assert.equal(rows.some((r) => r.id === nestedId.toLowerCase()), false);
    assert.equal(rows.some((r) => r.id === linkId.toLowerCase()), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
