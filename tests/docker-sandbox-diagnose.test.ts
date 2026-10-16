import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { listDockerSandboxContainers } from "../src/policy/docker-diagnose.js";

function fakeSpawn(opts: {
  code?: number;
  stdout?: string;
  stderr?: string;
  error?: Error;
}) {
  return ((_cmd: string, _args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    // 防止 Node 在 listener 挂上前把 error 当未捕获抛出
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

describe("listDockerSandboxContainers (L-M4)", () => {
  it("lists containers (read-only)", async () => {
    const result = await listDockerSandboxContainers({
      spawnFn: fakeSpawn({
        stdout: "CONTAINER ID\tNAMES\tSTATUS\tLABELS\nabc\tdw-tool-1\tExited\tdw-tool-sandbox=x\n",
      }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.empty).toBe(false);
      expect(result.output).toContain("dw-tool-1");
    }
  });

  it("reports empty when only header", async () => {
    const result = await listDockerSandboxContainers({
      spawnFn: fakeSpawn({ stdout: "CONTAINER ID\tNAMES\tSTATUS\tLABELS\n" }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.empty).toBe(true);
  });

  it("docker unavailable → ok:false (no throw)", async () => {
    const result = await listDockerSandboxContainers({
      spawnFn: fakeSpawn({ error: new Error("ENOENT") }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("docker-unavailable");
  });
});
