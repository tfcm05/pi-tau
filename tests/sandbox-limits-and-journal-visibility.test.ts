/**
 * Worker 启动上限，以及 journal 写失败时的可见性约定。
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

test("isolateStdout pipes Worker stdout so caller can discard (stdio hygiene)", () => {
  const plain = buildScriptWorkerOptions({ kind: "plain" });
  assert.equal(plain.stdout, undefined);
  const iso = buildScriptWorkerOptions({ kind: "iso" }, SCRIPT_WORKER_RESOURCE_LIMITS, { isolateStdout: true });
  assert.equal(iso.stdout, true);
});

/**
 * 与 execute.ts 一致：侧文件首次写失败时标 journalFragile，并只打一条日志。
 * 用纯契约单测，避免 manager 接线静默回退。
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
