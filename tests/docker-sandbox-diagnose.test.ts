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

test("prune：confirmed + 外来名 → 跳过且不 rm", async () => {
  const calls: string[][] = [];
  const spawnFn = ((cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (args[0] === "ps") {
        // 仅 label 下的合法名
        child.stdout.emit("data", "dw-labeled-ok\n");
        child.emit("close", 0);
        return;
      }
      if (args[0] === "rm" && args.includes("foreign-container")) {
        child.stderr.emit("data", "foreign must not be rm'd");
        child.emit("close", 1);
        return;
      }
      // 合法 labeled 名允许 rm 成功
      child.emit("close", 0);
    });
    return child;
  }) as typeof import("node:child_process").spawn;

  const result = await pruneDockerSandboxContainers({
    confirmed: true,
    names: ["foreign-container", "dw-labeled-ok"],
    spawnFn,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed, ["dw-labeled-ok"]);
  assert.ok(result.skipped.some((s) => /foreign-container/.test(s) && /refused|not labeled/.test(s)));
  const rmCalls = calls.filter((c) => c[1] === "rm");
  assert.equal(rmCalls.length, 1, `rm calls: ${JSON.stringify(rmCalls)}`);
  assert.deepEqual(rmCalls[0], ["docker", "rm", "-f", "dw-labeled-ok"]);
  assert.ok(!rmCalls.some((c) => c.includes("foreign-container")));
});

test("prune：仅外来名 → 不 rm，removed 空", async () => {
  const rmArgs: string[][] = [];
  const spawnFn = ((cmd: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (args[0] === "ps") {
        child.stdout.emit("data", "only-sandbox\n");
        child.emit("close", 0);
        return;
      }
      rmArgs.push(args);
      child.emit("close", 0);
    });
    return child;
  }) as typeof import("node:child_process").spawn;

  const result = await pruneDockerSandboxContainers({
    confirmed: true,
    names: ["totally-foreign"],
    spawnFn,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed, []);
  assert.equal(rmArgs.length, 0);
  assert.ok(result.skipped.some((s) => /totally-foreign/.test(s)));
});
