import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { listDockerSandboxContainers, pruneDockerSandboxContainers } from "../src/sealed-tool-policy/docker-diagnose.js";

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


test("prune：显式 names:[] → no-op，不 rm", async () => {
  let spawned = 0;
  const result = await pruneDockerSandboxContainers({
    confirmed: true,
    names: [],
    spawnFn: ((..._args: unknown[]) => {
      spawned++;
      throw new Error("should not spawn for empty names");
    }) as typeof import("node:child_process").spawn,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed, []);
  assert.match(result.detail ?? "", /names is empty/);
  assert.equal(spawned, 0, "empty names must not touch docker");
});

test("prune：省略 names → 删除全部 labeled", async () => {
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
        child.stdout.emit("data", "a\nb\n");
        child.emit("close", 0);
        return;
      }
      child.emit("close", 0);
    });
    return child;
  }) as typeof import("node:child_process").spawn;

  const result = await pruneDockerSandboxContainers({ confirmed: true, spawnFn });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed.sort(), ["a", "b"]);
  const rmCalls = calls.filter((c) => c[1] === "rm");
  assert.equal(rmCalls.length, 2);
});

test("prune：label 列举失败（exit 1/127/124）→ 在任何 rm 之前返回", async () => {
  for (const [code, reason] of [
    [1, "failed"],
    [127, "docker-unavailable"],
    [124, "timeout"],
  ] as const) {
    const rmArgs: string[][] = [];
    const spawnFn = ((_cmd: string, args: string[]) => {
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
          child.stderr.emit("data", `ps exit ${code}`);
          child.emit("close", code);
          return;
        }
        rmArgs.push(args);
        child.emit("close", 0);
      });
      return child;
    }) as typeof import("node:child_process").spawn;

    const result = await pruneDockerSandboxContainers({
      confirmed: true,
      names: ["anything"],
      spawnFn,
    });
    assert.equal(result.ok, false, `code ${code}`);
    if (!result.ok) assert.equal(result.reason, reason, `code ${code}`);
    assert.equal(rmArgs.length, 0, `rm must not run after ps exit ${code}`);
  }
});


test("prune：names 含重复 labeled 名 → 只 rm 一次", async () => {
  const rmArgs: string[][] = [];
  const spawnFn = ((_cmd: string, args: string[]) => {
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
        child.stdout.emit("data", "dup-box\n");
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
    names: ["dup-box", "dup-box", "dup-box"],
    spawnFn,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.removed, ["dup-box"]);
  assert.equal(rmArgs.length, 1, `rm must run once; got ${JSON.stringify(rmArgs)}`);
  assert.deepEqual(rmArgs[0], ["rm", "-f", "dup-box"]);
});
