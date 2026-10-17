import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { listDockerSandboxContainers, pruneDockerSandboxContainers } from "../src/policy/docker-diagnose.js";

function fakeSpawn(opts: { code?: number; stdout?: string; stderr?: string; error?: Error }) {
  return ((_cmd: string, _args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.on("error", () => {});
    setImmediate(() => {
      if (opts.error) {
        child.emit("error", opts.error);
        return;
      }
      if (opts.stdout) child.stdout.emit("data", opts.stdout);
      if (opts.stderr) child.stderr.emit("data", opts.stderr);
      child.emit("close", opts.code ?? 0);
    });
    return child;
  }) as typeof import("node:child_process").spawn;
}

test("lists containers (read-only)", async () => {
  const result = await listDockerSandboxContainers({
    spawnFn: fakeSpawn({
      stdout: "CONTAINER ID\tNAMES\tSTATUS\tLABELS\nabc\tdw-tool-1\tExited\tdw-tool-sandbox=x\n",
    }),
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.empty, false);
    assert.match(result.output, /dw-tool-1/);
  }
});

test("reports empty when only header", async () => {
  const result = await listDockerSandboxContainers({
    spawnFn: fakeSpawn({ stdout: "CONTAINER ID\tNAMES\tSTATUS\tLABELS\n" }),
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.empty, true);
});

test("docker unavailable → ok:false (no throw)", async () => {
  const result = await listDockerSandboxContainers({
    spawnFn: fakeSpawn({ error: new Error("ENOENT") }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "docker-unavailable");
});

test("pruneDockerSandboxContainers：未 confirmed → fail-closed，不调 docker", async () => {
  let spawned = 0;
  const result = await pruneDockerSandboxContainers({
    confirmed: false,
    spawnFn: ((..._args: unknown[]) => {
      spawned++;
      throw new Error("should not spawn");
    }) as typeof import("node:child_process").spawn,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "not-confirmed");
  assert.equal(spawned, 0);
});
