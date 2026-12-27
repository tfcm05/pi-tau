import test from "node:test";
import assert from "node:assert/strict";
import {
  SCRIPT_WORKER_RESOURCE_LIMITS,
  buildScriptWorkerOptions,
} from "../../../src/sandbox/limits.js";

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
