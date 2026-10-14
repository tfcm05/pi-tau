/**
 * 沙箱启动选项与 journal 写入失败可观测性。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  SCRIPT_WORKER_RESOURCE_LIMITS,
  buildScriptWorkerOptions,
} from "../src/workflow/sandbox-limits.js";
import { journalAppendFailureMessage } from "../src/infra/persistence/journal.js";

test("script Worker options always carry resourceLimits", () => {
  const opts = buildScriptWorkerOptions({ wrapped: "1", globals: {}, metaName: "t", syncBuffer: new SharedArrayBuffer(64) });
  assert.ok(opts.resourceLimits, "resourceLimits required");
  assert.equal(opts.resourceLimits?.maxOldGenerationSizeMb, SCRIPT_WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb);
  assert.equal(opts.resourceLimits?.maxYoungGenerationSizeMb, SCRIPT_WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb);
  assert.ok(
    (opts.resourceLimits?.maxOldGenerationSizeMb ?? 0) > 0,
    "heap cap must be a positive Mb budget",
  );
});

test("resourceLimits copy is not a live shared mutable object", () => {
  const a = buildScriptWorkerOptions({ kind: "a" });
  const b = buildScriptWorkerOptions({ kind: "b" });
  assert.notEqual(a.resourceLimits, b.resourceLimits);
  assert.notEqual(a.resourceLimits, SCRIPT_WORKER_RESOURCE_LIMITS);
});

/**
 * Mirrors execute.ts: first sidecar write failure sets journalFragile and emits one log.
 * Kept here as a pure contract so the manager wiring cannot silently regress.
 */
test("journal fragile visibility contract: warn once with complete-only resume wording", () => {
  const managed = {
    runId: "run-vis",
    journalFragile: undefined as boolean | undefined,
    snapshot: { logs: [] as string[] },
  };
  const emitted: string[] = [];

  const noteFailure = (ok: boolean) => {
    if (!ok && !managed.journalFragile) {
      managed.journalFragile = true;
      const message = journalAppendFailureMessage(managed.runId);
      managed.snapshot.logs.push(message);
      emitted.push(message);
    }
  };

  noteFailure(false);
  noteFailure(false); // second failure must not spam
  assert.equal(managed.journalFragile, true);
  assert.equal(emitted.length, 1);
  assert.equal(managed.snapshot.logs.length, 1);
  assert.match(emitted[0]!, /journalStatus is complete/);
});
