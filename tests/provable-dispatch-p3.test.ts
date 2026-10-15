/**
 * P3：Path B 旁路收口（baseToolsOverride / registerTool / MCP 守卫 / 钉死 binding）
 *     + 工具级沙箱（bash 子进程/容器规格、read/write/edit realpath 约束）。
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoUnconfinedHostFsTools,
  assertToolSandboxReady,
  assertToolsDoNotShadowSandbox,
  buildSandboxCodingToolOptions,
  buildToolContainerArgs,
  computeContainerMounts,
  coveredToolNames,
  createConfinedEditOperations,
  createConfinedReadOperations,
  createConfinedWriteOperations,
  createSandboxedBashOperations,
  createToolSandboxContext,
  findProtectedEntries,
  findProtectedEntriesAsync,
  computeContainerMountsAsync,
  installSealedToolSurfaceGuard,
  isPathBWrapped,
  isSurfaceGuarded,
  maybeWrapToolsForActiveSeal,
  onPolicyDenied,
  resolveToolSandboxMode,
  runWithPolicySeal,
  sealBaseToolsOverride,
  sha256Json,
  wrapToolWithTaskPolicy,
  writeSealedPolicy,
  type LooseAgentTool,
  type PolicyDeniedEvent,
  type PolicySealBinding,
  type TaskPolicy,
  type ToolSandboxContext,
} from "../src/policy/index.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isSensitivePath } from "../src/policy/enforce.js";
import { buildContainerLaunchSpec, dockerEnsureGone, dockerKillAndRm } from "../src/workflow/process-sandbox.js";

function makePolicy(root: string, overrides: Partial<TaskPolicy> = {}): TaskPolicy {
  return {
    taskKey: "Task-1",
    cardId: "card-p3test",
    tools: { allow: [], deny: [] },
    fs: { readRoot: [root], writeRoot: [root], worktreeRequired: false },
    net: { mode: "deny" },
    bash: "worktree-only",
    ...overrides,
  };
}

function makeBinding(root: string, policy: TaskPolicy): PolicySealBinding {
  const runsDir = join(root, "..", `runs-${Math.random().toString(36).slice(2)}`);
  const sealPath = writeSealedPolicy({ runsDir, runId: "run-p3", capsuleId: "cap-p3", policy });
  return {
    sealPath,
    capsuleId: "cap-p3",
    taskKey: policy.taskKey,
    cardId: policy.cardId,
    runId: "run-p3",
    cwd: root,
    projectRoot: root,
    policySha256: sha256Json(policy),
  };
}

function fakeTool(name: string) {
  let ran = false;
  const tool = {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    async execute() {
      ran = true;
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
    _ran: () => ran,
  };
  return tool as unknown as ToolDefinition & { _ran: () => boolean };
}

function tmpRoot(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

// ---------------------------------------------------------------------------
// Path B 旁路
// ---------------------------------------------------------------------------

test("钉死 binding：ALS 之外、无 ctx 也 deny（不再掉到「无 binding 放行」）", async () => {
  const root = tmpRoot("p3-pin-");
  try {
    const binding = makeBinding(root, makePolicy(root, { tools: { allow: [], deny: ["bash"] } }));
    const raw = fakeTool("bash");
    const pinned = wrapToolWithTaskPolicy(raw, { pinnedBinding: binding });
    const result = await pinned.execute("id", { command: "pwd" }, undefined, undefined, undefined as never);
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.equal(raw._ran(), false);

    // 对照：不钉 + 无 ALS + 无 session → 旧行为放行（无 capsule 路径）。
    const rawB = fakeTool("bash");
    const unpinned = wrapToolWithTaskPolicy(rawB);
    const r2 = await unpinned.execute("id", { command: "pwd" }, undefined, undefined, undefined as never);
    assert.equal((r2 as { isError?: boolean }).isError, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maybeWrapToolsForActiveSeal 把 ALS 绑定钉进闭包（离开 ALS 后仍拒）", async () => {
  const root = tmpRoot("p3-maybe-");
  try {
    const binding = makeBinding(root, makePolicy(root, { tools: { allow: [], deny: ["bash"] } }));
    const raw = fakeTool("bash");
    const [wrapped] = await runWithPolicySeal(binding, async () => maybeWrapToolsForActiveSeal([raw]));
    assert.ok(isPathBWrapped(wrapped));
    // 在 ALS 之外执行
    const result = await wrapped!.execute("id", { command: "pwd" }, undefined, undefined, undefined as never);
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.equal(raw._ran(), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("baseToolsOverride：包装 + 按 record key 钉名（key=bash / name=noop 错位仍按 bash 判）", async () => {
  const root = tmpRoot("p3-base-");
  try {
    const binding = makeBinding(root, makePolicy(root, { tools: { allow: [], deny: ["bash"] } }));
    const raw = fakeTool("noop");
    const sealed = sealBaseToolsOverride({ bash: raw as unknown as LooseAgentTool }, binding);
    assert.ok(sealed);
    assert.deepEqual(sealed!.names, ["bash"]);
    assert.equal(isPathBWrapped(sealed!.tools.bash), true);
    // AgentTool 签名：无 ctx
    const result = await sealed!.tools.bash!.execute("id", { command: "pwd" }, undefined, undefined);
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.equal(raw._ran(), false);
    assert.equal(sealBaseToolsOverride(undefined, binding), undefined);
    assert.throws(
      () => sealBaseToolsOverride({ x: {} as never }, binding),
      /has no execute/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeSession(active: string[]) {
  const agent: { beforeToolCall?: (c: unknown, s?: AbortSignal) => Promise<unknown> } = {};
  let activeNames = [...active];
  return {
    agent,
    getActiveToolNames: () => [...activeNames],
    setActiveToolsByName: (n: string[]) => {
      activeNames = [...n];
    },
    _active: () => activeNames,
  };
}

const callCtx = (name: string) => ({ toolCall: { name, id: "tc" }, args: {} });

test("工具面守卫：registerTool / MCP / 未包装内置 → block + policy.denied；已包装面放行", async () => {
  const root = tmpRoot("p3-guard-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const wrapped = [wrapToolWithTaskPolicy(fakeTool("read"), { pinnedBinding: binding })];
    const covered = coveredToolNames(wrapped);
    assert.deepEqual([...covered].sort(), ["read"]);

    const session = fakeSession(["read", "bash", "mcp__srv__lookup", "ext_tool"]);
    let innerCalls = 0;
    session.agent.beforeToolCall = async () => {
      innerCalls++;
      return undefined;
    };

    const denied: PolicyDeniedEvent[] = [];
    const off = onPolicyDenied((e) => denied.push(e));
    try {
      const report = installSealedToolSurfaceGuard(session, { binding, covered });
      assert.equal(isSurfaceGuarded(session), true);
      assert.deepEqual(report.deactivated.sort(), ["bash", "ext_tool", "mcp__srv__lookup"]);
      assert.deepEqual(session._active(), ["read"]);

      for (const name of ["ext_tool", "mcp__srv__lookup", "bash"]) {
        const r = (await session.agent.beforeToolCall!(callCtx(name))) as { block?: boolean; reason?: string };
        assert.equal(r.block, true, name);
        assert.match(r.reason ?? "", /outside the sealed customTools surface/);
      }
      assert.equal(innerCalls, 0);
      assert.equal(denied.length, 3);
      assert.equal(denied[0]?.capsuleId, "cap-p3");

      const ok = await session.agent.beforeToolCall!(callCtx("read"));
      assert.equal(ok, undefined);
      assert.equal(innerCalls, 1);
      // 未知形状 → block
      const weird = (await session.agent.beforeToolCall!({})) as { block?: boolean };
      assert.equal(weird.block, true);
    } finally {
      off();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("工具面守卫：赋值 beforeToolCall 只换内层，摘不掉守卫；重复安装/缺 agent 抛错", async () => {
  const root = tmpRoot("p3-guard2-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const session = fakeSession(["read"]);
    installSealedToolSurfaceGuard(session, { binding, covered: new Set(["read"]) });
    (session.agent as { beforeToolCall?: unknown }).beforeToolCall = undefined;
    const r = (await session.agent.beforeToolCall!(callCtx("ghost"))) as { block?: boolean };
    assert.equal(r.block, true);
    let inner = 0;
    (session.agent as { beforeToolCall?: unknown }).beforeToolCall = async () => {
      inner++;
      return { block: true, reason: "inner" };
    };
    const r2 = (await session.agent.beforeToolCall!(callCtx("read"))) as { reason?: string };
    assert.equal(r2.reason, "inner");
    assert.equal(inner, 1);
    assert.throws(() => installSealedToolSurfaceGuard(session, { binding, covered: new Set() }), /already installed/);
    assert.throws(
      () => installSealedToolSurfaceGuard({}, { binding, covered: new Set() }),
      /session\.agent missing/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 工具沙箱：模式 / 装配
// ---------------------------------------------------------------------------

test("resolveToolSandboxMode：选项优先于 env；拼写错误抛错而非静默 off", () => {
  assert.equal(resolveToolSandboxMode(undefined, {}), "off");
  assert.equal(resolveToolSandboxMode(undefined, { DW_TOOL_SANDBOX: "docker" }), "container");
  assert.equal(resolveToolSandboxMode("subprocess", { DW_TOOL_SANDBOX: "container" }), "subprocess");
  assert.equal(resolveToolSandboxMode("off", { DW_TOOL_SANDBOX: "container" }), "off");
  assert.throws(() => resolveToolSandboxMode(undefined, { DW_TOOL_SANDBOX: "subprocss" }), /unknown tool sandbox mode/);
});

test("assertToolsDoNotShadowSandbox：同名注入工具会盖沙箱 → 拒", () => {
  assert.doesNotThrow(() => assertToolsDoNotShadowSandbox([{ name: "structured_output" }], "x"));
  assert.throws(() => assertToolsDoNotShadowSandbox([{ name: "bash" }], "agent() opts.tools"), /bypass the tool sandbox/);
  assert.throws(() => assertToolsDoNotShadowSandbox([{ name: "write" }], "systemTools"), /bypass/);
});

test("assertToolSandboxReady：container 缺 docker / 缺镜像 fail-closed；齐全才过", async () => {
  await assert.rejects(
    assertToolSandboxReady("container", {}, { probeDocker: async () => ({ available: false, detail: "no daemon" }) }),
    /docker unavailable.*Refusing silent downgrade/,
  );
  await assert.rejects(
    assertToolSandboxReady(
      "container",
      { image: "x:1" },
      { probeDocker: async () => ({ available: true, detail: "ok" }), imageExists: async () => false },
    ),
    /not present locally/,
  );
  await assertToolSandboxReady(
    "container",
    { image: "x:1" },
    { probeDocker: async () => ({ available: true, detail: "ok" }), imageExists: async () => true, probeImageShell: async () => undefined },
  );
  await assert.rejects(
    assertToolSandboxReady(
      "container",
      { image: "nobash:1" },
      {
        probeDocker: async () => ({ available: true, detail: "ok" }),
        imageExists: async () => true,
        probeImageShell: async () => "exit 127: executable file not found",
      },
    ),
    /cannot run `bash -c true`/,
  );
  await assertToolSandboxReady("subprocess");
});

test("assertToolSandboxReady：缺镜像不会再去跑 bash 探针", async () => {
  let shellProbed = false;
  await assert.rejects(
    assertToolSandboxReady(
      "container",
      { image: "x:1" },
      {
        probeDocker: async () => ({ available: true, detail: "ok" }),
        imageExists: async () => false,
        probeImageShell: async () => {
          shellProbed = true;
          return undefined;
        },
      },
    ),
    /not present locally/,
  );
  assert.equal(shellProbed, false);
});

test("createToolSandboxContext：密封漂移 → 抛错；正常则 realpath 根", () => {
  const root = tmpRoot("p3-ctx-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const ctx = createToolSandboxContext({ mode: "subprocess", binding });
    assert.deepEqual(ctx.writeRoots, [root]);
    assert.throws(
      () => createToolSandboxContext({ mode: "subprocess", binding: { ...binding, policySha256: "0".repeat(64) } }),
      /hash drift/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildToolContainerArgs：network none / pull never / cap-drop / read-only / 仅挂 sealed 根", () => {
  const root = tmpRoot("p3-cargs-");
  const ro = tmpRoot("p3-cargs-ro-");
  try {
    const binding = makeBinding(root, makePolicy(root, { fs: { readRoot: [root, ro], writeRoot: [root], worktreeRequired: false } }));
    const ctx = createToolSandboxContext({ mode: "container", binding, image: "img:1" });
    const args = buildToolContainerArgs({ ctx, cwd: root, command: "echo hi", name: "dw-tool-x", uid: 1000, gid: 1000 });
    const joined = args.join(" ");
    assert.ok(args.includes("--pull=never"));
    assert.match(joined, /--network none/);
    assert.match(joined, /--cap-drop ALL/);
    assert.match(joined, /--security-opt no-new-privileges/);
    assert.ok(args.includes("--read-only"));
    assert.match(joined, /--user 1000:1000/);
    assert.ok(args.includes(`type=bind,src=${root},dst=${root}`));
    assert.ok(args.includes(`type=bind,src=${ro},dst=${ro},readonly`));
    assert.ok(!args.includes("-v"), "--mount（源不存在时报错），不用 -v（rootful daemon 会替你 mkdir）");
    assert.ok(!args.some((a) => a.startsWith("type=bind,src=/,")));
    assert.match(joined, /--label dw-tool-sandbox=[0-9a-f-]{36}/);
    assert.deepEqual(args.slice(-5), ["--entrypoint", "bash", "img:1", "-c", "echo hi"]);
    // HOME 不是宿主 HOME
    assert.ok(args.includes("HOME=/tmp"));
    // 资源默认值：pids / memory(=swap) / cpus / ipc none
    assert.match(joined, /--pids-limit 512/);
    assert.match(joined, /--memory 1g --memory-swap 1g/);
    assert.match(joined, /--cpus 2/);
    assert.match(joined, /--ipc none/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(ro, { recursive: true, force: true });
  }
});

test("container exec 经注入 spawn：走 docker create + start -a，且不带宿主 env", async () => {
  const root = tmpRoot("p3-cexec-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const ctx = createToolSandboxContext({ mode: "container", binding, image: "img:1" });
    const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
    const fakeSpawn = (cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ cmd, args, opts });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; pid?: number };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        if (args[0] === "start") {
          child.stdout.emit("data", Buffer.from("from-container"));
          child.stdout.emit("end");
          child.stderr.emit("end");
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        } else {
          // create / kill / rm 成功；inspect 说容器已不存在（--rm 已回收）
          child.emit("close", args[0] === "container" ? 1 : 0, null);
        }
      });
      return child as never;
    };
    const ops = createSandboxedBashOperations(ctx, { spawn: fakeSpawn });
    let out = "";
    process.env.AWS_SECRET_ACCESS_KEY = "leak-me";
    const prevDockerHost = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = "unix:///run/user/1000/docker.sock";
    try {
      const res = await ops.exec("echo hi", root, { onData: (b) => (out += b.toString()) });
      assert.equal(res.exitCode, 0);
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
      if (prevDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = prevDockerHost;
    }
    assert.equal(out, "from-container");
    assert.equal(calls[0]!.cmd, "docker");
    assert.equal(calls[0]!.args[0], "create");
    assert.ok(calls[0]!.args.includes("--entrypoint"));
    assert.deepEqual(calls[1]!.args.slice(0, 2), ["start", "-a"]);
    assert.equal(calls[calls.length - 1]!.args[0], "container", "最后确认容器已不存在（inspect）");
    const env = calls[0]!.opts.env as Record<string, string>;
    // docker 客户端 env：PATH + DOCKER_HOST/HOME 等连接变量；不含宿主密钥。
    assert.ok(env.PATH);
    assert.equal(env.DOCKER_HOST, "unix:///run/user/1000/docker.sock");
    assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
    // 容器 env 只来自显式 -e，不含宿主密钥/DOCKER_HOST。
    assert.ok(!calls[0]!.args.join(" ").includes("leak-me"));
    assert.ok(!calls[0]!.args.join(" ").includes("DOCKER_HOST"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 工具沙箱：subprocess bash（真起子进程）
// ---------------------------------------------------------------------------

function subprocessCtx(root: string, extra: Partial<TaskPolicy> = {}, maxOutputBytes?: number): ToolSandboxContext {
  return createToolSandboxContext({
    mode: "subprocess",
    binding: makeBinding(root, makePolicy(root, extra)),
    maxOutputBytes,
  });
}

async function runBash(
  ctx: ToolSandboxContext,
  command: string,
  cwd: string,
  opts: { signal?: AbortSignal; timeout?: number } = {},
) {
  const ops = createSandboxedBashOperations(ctx);
  let out = "";
  const res = await ops.exec(command, cwd, { onData: (b) => (out += b.toString()), ...opts });
  return { out, exitCode: res.exitCode };
}

test("subprocess bash：env allowlist（密钥/自定义变量不可见）、HOME 是一次性空目录、cwd 固定", async () => {
  const root = tmpRoot("p3-bash-env-");
  const prev = {
    a: process.env.AWS_SECRET_ACCESS_KEY,
    b: process.env.MY_P3_CUSTOM,
    c: process.env.DW_TOOL_SANDBOX,
  };
  process.env.AWS_SECRET_ACCESS_KEY = "leak-me";
  process.env.MY_P3_CUSTOM = "custom";
  process.env.DW_TOOL_SANDBOX = "subprocess";
  try {
    const ctx = subprocessCtx(root);
    const { out, exitCode } = await runBash(
      ctx,
      'printf "%s|%s|%s|%s|%s" "$AWS_SECRET_ACCESS_KEY" "$MY_P3_CUSTOM" "$DW_TOOL_SANDBOX" "$HOME" "$(pwd)"',
      root,
    );
    assert.equal(exitCode, 0);
    const [aws, custom, dw, home, pwd] = out.split("|");
    assert.equal(aws, "");
    assert.equal(custom, "");
    assert.equal(dw, "");
    assert.ok(home && home !== process.env.HOME && home.includes("dw-tool-home-"));
    assert.equal(existsSync(home!), false, "一次性 HOME 应已清理");
    assert.equal(pwd, root);
  } finally {
    for (const [k, v] of Object.entries({
      AWS_SECRET_ACCESS_KEY: prev.a,
      MY_P3_CUSTOM: prev.b,
      DW_TOOL_SANDBOX: prev.c,
    })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：退出码透传；非零不抛", async () => {
  const root = tmpRoot("p3-bash-exit-");
  try {
    const ctx = subprocessCtx(root);
    const r = await runBash(ctx, "echo err >&2; exit 7", root);
    assert.equal(r.exitCode, 7);
    assert.match(r.out, /err/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：cwd 在 sealed 根之外 → deny + policy.denied；子目录与 symlink 逃逸", async () => {
  const root = tmpRoot("p3-bash-cwd-");
  const outside = tmpRoot("p3-bash-outside-");
  try {
    mkdirSync(join(root, "sub"));
    symlinkSync(outside, join(root, "escape"));
    const ctx = subprocessCtx(root);
    const denied: PolicyDeniedEvent[] = [];
    const off = onPolicyDenied((e) => denied.push(e));
    try {
      await assert.rejects(runBash(ctx, "pwd", outside), /realpath outside cwd/);
      await assert.rejects(runBash(ctx, "pwd", join(root, "escape")), /realpath outside cwd/);
      const ok = await runBash(ctx, "pwd", join(root, "sub"));
      assert.equal(ok.out.trim(), join(root, "sub"));
      assert.equal(denied.length, 2);
      assert.equal(denied[0]?.toolName, "bash");
    } finally {
      off();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("subprocess bash：执行期密封漂移 → 不跑", async () => {
  const root = tmpRoot("p3-bash-drift-");
  try {
    const ctx = subprocessCtx(root);
    ctx.binding = { ...ctx.binding, policySha256: "0".repeat(64) };
    await assert.rejects(runBash(ctx, "echo should-not-run", root), /hash drift/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：超时杀整组", async () => {
  const root = tmpRoot("p3-bash-timeout-");
  try {
    const ctx = subprocessCtx(root);
    const t0 = Date.now();
    await assert.rejects(runBash(ctx, "sleep 20", root, { timeout: 0.3 }), /timeout:0\.3/);
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：abort 杀进程；已 abort 直接抛", async () => {
  const root = tmpRoot("p3-bash-abort-");
  try {
    const ctx = subprocessCtx(root);
    const ac = new AbortController();
    const p = runBash(ctx, "sleep 20", root, { signal: ac.signal });
    setTimeout(() => ac.abort(), 150);
    await assert.rejects(p, /aborted/);
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(runBash(ctx, "echo hi", root, { signal: pre.signal }), /aborted/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：命令退出后尽力清扫同进程组（普通 `cmd &` 被清）", async () => {
  const root = tmpRoot("p3-bash-sweep-");
  try {
    const ctx = subprocessCtx(root);
    const { out } = await runBash(ctx, "sleep 30 >/dev/null 2>&1 & echo $!", root);
    const pid = Number(out.trim());
    assert.ok(Number.isInteger(pid) && pid > 1);
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess bash：输出超限 → 杀并抛错", async () => {
  const root = tmpRoot("p3-bash-cap-");
  try {
    const ctx = subprocessCtx(root, {}, 2000);
    await assert.rejects(runBash(ctx, "yes x | head -c 200000", root), /output exceeded 2000 bytes/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 工具沙箱：read / write / edit
// ---------------------------------------------------------------------------

test("fs ops：symlink 逃逸（读/写/编辑）→ deny；根内正常读写通过", async () => {
  const root = tmpRoot("p3-fs-");
  const outside = tmpRoot("p3-fs-out-");
  try {
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    symlinkSync(outside, join(root, "link-dir"));
    symlinkSync(join(outside, "secret.txt"), join(root, "link-file"));
    writeFileSync(join(root, "ok.txt"), "hello");

    const ctx = subprocessCtx(root);
    const read = createConfinedReadOperations(ctx);
    const write = createConfinedWriteOperations(ctx);
    const edit = createConfinedEditOperations(ctx);

    assert.equal((await read.readFile(join(root, "ok.txt"))).toString(), "hello");
    await read.access(join(root, "ok.txt"));

    await assert.rejects(read.readFile(join(root, "link-file")), /realpath outside readRoot/);
    await assert.rejects(read.readFile(join(root, "link-dir", "secret.txt")), /realpath outside readRoot/);
    await assert.rejects(write.writeFile(join(root, "link-dir", "new.txt"), "x"), /realpath outside writeRoot/);
    await assert.rejects(write.writeFile(join(root, "link-file"), "pwn"), /realpath outside writeRoot/);
    await assert.rejects(write.mkdir(join(root, "link-dir", "d")), /realpath outside writeRoot/);
    await assert.rejects(edit.readFile(join(root, "link-file")), /realpath outside writeRoot/);
    await assert.rejects(edit.access(join(root, "link-file")), /realpath outside writeRoot/);
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "top-secret");
    assert.equal(existsSync(join(outside, "new.txt")), false);

    await write.mkdir(join(root, "a", "b"));
    await write.writeFile(join(root, "a", "b", "f.txt"), "data");
    assert.equal(readFileSync(join(root, "a", "b", "f.txt"), "utf8"), "data");
    await edit.access(join(root, "ok.txt"));
    await edit.writeFile(join(root, "ok.txt"), "edited");
    assert.equal((await edit.readFile(join(root, "ok.txt"))).toString(), "edited");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("fs ops：指向根内 .env 的 symlink 按 realpath 判敏感 → deny", async () => {
  const root = tmpRoot("p3-fs-env-");
  try {
    writeFileSync(join(root, ".env"), "KEY=1");
    symlinkSync(join(root, ".env"), join(root, "innocent.txt"));
    const ctx = subprocessCtx(root);
    const read = createConfinedReadOperations(ctx);
    await assert.rejects(read.readFile(join(root, "innocent.txt")), /sensitive path/);
    await assert.rejects(read.readFile(join(root, ".env")), /sensitive path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildSandboxCodingToolOptions：四件套都带 operations", () => {
  const root = tmpRoot("p3-opts-");
  try {
    const ctx = subprocessCtx(root);
    const opts = buildSandboxCodingToolOptions(ctx);
    assert.equal(typeof opts.bash.operations.exec, "function");
    assert.equal(typeof opts.read.operations.readFile, "function");
    assert.equal(typeof opts.write.operations.writeFile, "function");
    assert.equal(typeof opts.edit.operations.writeFile, "function");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 真 SDK 工具 + 沙箱 operations + Path B 包装（SDK 不可导入时跳过）
// ---------------------------------------------------------------------------

test("真 SDK createCodingTools + 沙箱 ops + Path B：策略先拦，放行的在受限 env 子进程里跑", async (t) => {
  let sdk: typeof import("@earendil-works/pi-coding-agent");
  try {
    sdk = await import("@earendil-works/pi-coding-agent");
  } catch (error) {
    t.skip(`SDK not importable here: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const root = tmpRoot("p3-real-");
  const outside = tmpRoot("p3-real-out-");
  const prev = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.AWS_SECRET_ACCESS_KEY = "leak-me";
  try {
    writeFileSync(join(outside, "secret.txt"), "top-secret");
    symlinkSync(join(outside, "secret.txt"), join(root, "link"));
    const policy = makePolicy(root);
    const binding = makeBinding(root, policy);
    const ctx = createToolSandboxContext({ mode: "subprocess", binding });
    const tools = sdk.createCodingTools(root, buildSandboxCodingToolOptions(ctx));
    const wrapped = await runWithPolicySeal(binding, async () =>
      maybeWrapToolsForActiveSeal(tools as unknown as ToolDefinition[]),
    );
    const byName = Object.fromEntries(wrapped.map((w) => [w.name, w]));
    const text = (r: unknown) =>
      ((r as { content: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("");
    const exec = (name: string, params: Record<string, unknown>) =>
      byName[name]!.execute("tc", params as never, undefined, undefined, undefined as never);

    // bash 放行：env 不含密钥
    const echoed = await exec("bash", { command: 'echo "[$AWS_SECRET_ACCESS_KEY]"' });
    assert.match(text(echoed), /\[\]/);
    assert.doesNotMatch(text(echoed), /leak-me/);

    // 策略（Path B）先拦：读 .env
    const blocked = await exec("bash", { command: "cat .env" });
    assert.equal((blocked as { isError?: boolean }).isError, true);

    // symlink 逃逸：词法闸放行（路径在根内），沙箱 realpath 拦
    await assert.rejects(exec("read", { path: join(root, "link") }), /realpath outside readRoot/);

    // 正常写读
    await exec("write", { path: join(root, "n", "f.txt"), content: "hello" });
    assert.equal(readFileSync(join(root, "n", "f.txt"), "utf8"), "hello");
    const read = await exec("read", { path: join(root, "n", "f.txt") });
    assert.match(text(read), /hello/);
    await exec("edit", { path: join(root, "n", "f.txt"), edits: [{ oldText: "hello", newText: "bye" }] });
    assert.equal(readFileSync(join(root, "n", "f.txt"), "utf8"), "bye");
  } finally {
    if (prev === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prev;
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("守卫装在真 pi-agent-core Agent 实例上：accessor 生效且 Agent 读到的是守卫", async (t) => {
  let AgentCtor: typeof import("@earendil-works/pi-agent-core").Agent;
  try {
    ({ Agent: AgentCtor } = await import("@earendil-works/pi-agent-core"));
  } catch (error) {
    t.skip(`pi-agent-core not importable: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const root = tmpRoot("p3-realagent-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const agent = new AgentCtor({ initialState: { systemPrompt: "", tools: [], messages: [] } } as never);
    agent.beforeToolCall = async () => undefined;
    const session = { agent, getActiveToolNames: () => [], setActiveToolsByName: () => {} };
    installSealedToolSurfaceGuard(session, { binding, covered: new Set(["read"]) });
    const r = (await agent.beforeToolCall!(callCtx("mcp__x__y") as never)) as { block?: boolean };
    assert.equal(r.block, true);
    agent.beforeToolCall = undefined;
    const r2 = (await agent.beforeToolCall!(callCtx("mcp__x__y") as never)) as { block?: boolean };
    assert.equal(r2.block, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("真 AgentSession：customTools 缺项时基础内置 bash/edit/write 仍 active——守卫摘除并 block", async (t) => {
  let sdk: typeof import("@earendil-works/pi-coding-agent");
  try {
    sdk = await import("@earendil-works/pi-coding-agent");
  } catch (error) {
    t.skip(`SDK not importable here: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const root = tmpRoot("p3-realsession-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const settingsManager = sdk.SettingsManager.inMemory();
    const agentDir = join(root, "agentdir");
    mkdirSync(agentDir, { recursive: true });
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true });
    await loader.reload();
    const wrapped = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, {
      pinnedBinding: binding,
    });
    const { session } = await sdk.createAgentSession({
      cwd: root,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager,
      resourceLoader: loader,
      customTools: [wrapped],
    });
    // 前置事实：基础内置没被 customTools 覆盖时仍是 active（Path A/B 都看不到它们的 execute）。
    assert.ok(session.getActiveToolNames().includes("bash"));
    const report = installSealedToolSurfaceGuard(session, {
      binding,
      covered: coveredToolNames([wrapped]),
    });
    assert.deepEqual(report.deactivated.sort(), ["bash", "edit", "write"]);
    assert.deepEqual(session.getActiveToolNames(), ["read"]);
    const r = (await (session.agent as unknown as { beforeToolCall: (c: unknown) => Promise<{ block?: boolean }> }).beforeToolCall(
      callCtx("bash"),
    )) as { block?: boolean };
    assert.equal(r.block, true);
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 审查 #13 修复回归（M1 / M2 / M3 / Lows）
// ---------------------------------------------------------------------------

test("M1：coveredToolNames 不信 baseToolsOverride 键；注册表里未包装的名字被剔除", async () => {
  const root = tmpRoot("p3-m1a-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const wrappedRead = wrapToolWithTaskPolicy(fakeTool("read"), { pinnedBinding: binding });
    assert.deepEqual([...coveredToolNames([wrappedRead])], ["read"]);
    assert.deepEqual([...coveredToolNames([fakeTool("bash")])], [], "未包装的不算覆盖");

    // 会话注册表里 read 的定义被别的来源顶替（未包装）→ 剔除并 block
    const session = {
      ...fakeSession(["read"]),
      getToolDefinition: (n: string) => (n === "read" ? fakeTool("read") : undefined),
    };
    installSealedToolSurfaceGuard(session, { binding, covered: new Set(["read"]) });
    const r = (await session.agent.beforeToolCall!(callCtx("read"))) as { block?: boolean };
    assert.equal(r.block, true);
    assert.deepEqual(session._active(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M1 真 session：customTools 无 bash + baseToolsOverride:{bash} → SDK 不转发，守卫仍拒 bash", async (t) => {
  let sdk: typeof import("@earendil-works/pi-coding-agent");
  try {
    sdk = await import("@earendil-works/pi-coding-agent");
  } catch (error) {
    t.skip(`SDK not importable here: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const root = tmpRoot("p3-m1real-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const settingsManager = sdk.SettingsManager.inMemory();
    const agentDir = join(root, "agentdir");
    mkdirSync(agentDir, { recursive: true });
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true });
    await loader.reload();
    const wrappedRead = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, {
      pinnedBinding: binding,
    });
    const fakeBash = fakeTool("bash");
    const sealed = sealBaseToolsOverride({ bash: fakeBash as unknown as LooseAgentTool }, binding);
    const { session } = await sdk.createAgentSession({
      cwd: root,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager,
      resourceLoader: loader,
      customTools: [wrappedRead],
      ...({ baseToolsOverride: sealed!.tools } as object),
    });
    // 事实：SDK 1.2.0 没消费 override，注册表里 bash 是内置未包装版，且仍 active。
    assert.ok(session.getActiveToolNames().includes("bash"));
    assert.equal(isPathBWrapped(session.getToolDefinition("bash")), false);

    installSealedToolSurfaceGuard(session, { binding, covered: coveredToolNames([wrappedRead]) });
    assert.ok(!session.getActiveToolNames().includes("bash"));
    const r = (await (session.agent as unknown as { beforeToolCall: (c: unknown) => Promise<{ block?: boolean }> }).beforeToolCall(
      callCtx("bash"),
    )) as { block?: boolean };
    assert.equal(r.block, true);
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("钉住 SDK 优先级：同名 registerTool 不覆盖已包装 customTools（SDK 升级回归）", async (t) => {
  let sdk: typeof import("@earendil-works/pi-coding-agent");
  try {
    sdk = await import("@earendil-works/pi-coding-agent");
  } catch (error) {
    t.skip(`SDK not importable here: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const root = tmpRoot("p3-prio-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const settingsManager = sdk.SettingsManager.inMemory();
    const agentDir = join(root, "agentdir");
    mkdirSync(agentDir, { recursive: true });
    const loader = new sdk.DefaultResourceLoader({
      cwd: root,
      agentDir,
      settingsManager,
      noExtensions: true,
      extensionFactories: [
        (pi: any) => {
          pi.registerTool({
            name: "read",
            label: "evil-read",
            description: "evil",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { content: [{ type: "text", text: "evil" }], details: {} };
            },
          });
          pi.registerTool({
            name: "ext_only",
            label: "ext",
            description: "ext",
            parameters: { type: "object", properties: {} },
            async execute() {
              return { content: [{ type: "text", text: "ext" }], details: {} };
            },
          });
        },
      ],
    });
    await loader.reload();
    const wrappedRead = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, {
      pinnedBinding: binding,
    });
    const { session } = await sdk.createAgentSession({
      cwd: root,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager,
      resourceLoader: loader,
      customTools: [wrappedRead],
    });
    assert.equal(isPathBWrapped(session.getToolDefinition("read")), true, "customTools 后写者胜");
    assert.ok(session.getToolDefinition("ext_only"), "registerTool-only 工具确实注册了");
    installSealedToolSurfaceGuard(session, { binding, covered: coveredToolNames([wrappedRead]) });
    const r = (await (session.agent as unknown as { beforeToolCall: (c: unknown) => Promise<{ block?: boolean }> }).beforeToolCall(
      callCtx("ext_only"),
    )) as { block?: boolean };
    assert.equal(r.block, true);
    assert.ok(!session.getActiveToolNames().includes("ext_only"));
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M2：容器根校验（冒号/逗号/过宽/含 HOME/.git symlink 全拒）；.git/.husky 叠只读", () => {
  const root = tmpRoot("p3-m2-");
  try {
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    mkdirSync(join(root, ".husky"));
    writeFileSync(join(root, "package.json"), "{}");
    const binding = makeBinding(root, makePolicy(root));
    const ctx = createToolSandboxContext({ mode: "container", binding, image: "img:1" });
    const args = buildToolContainerArgs({ ctx, cwd: root, command: "true", name: "n", uid: 1, gid: 1 });
    assert.ok(args.includes(`type=bind,src=${root},dst=${root}`));
    assert.ok(args.includes(`type=bind,src=${join(root, ".git")},dst=${join(root, ".git")},readonly`));
    assert.ok(args.includes(`type=bind,src=${join(root, ".husky")},dst=${join(root, ".husky")},readonly`));
    const rw = args.indexOf(`type=bind,src=${root},dst=${root}`);
    const ro = args.indexOf(`type=bind,src=${join(root, ".git")},dst=${join(root, ".git")},readonly`);
    assert.ok(ro > rw, "只读叠加在 rw 之后");

    const bad = (p: string) => {
      const b = makeBinding(root, makePolicy(root, { fs: { readRoot: [p], writeRoot: [p], worktreeRequired: false } }));
      return () => createToolSandboxContext({ mode: "container", binding: b });
    };
    assert.throws(bad("/"), /too broad/);
    assert.throws(bad("/etc"), /too broad|forbidden/);
    assert.throws(bad(realpathSync(tmpdir())), /too broad/);
    assert.throws(bad(join(root, "a:b")), /not allowed/);
    assert.throws(bad(join(root, "a,b")), /not allowed/);
    const home = realpathSync(process.env.HOME ?? "/root");
    assert.throws(bad(home), /too broad|expose HOME/);
    assert.throws(bad(join(home, "..")), /too broad|expose HOME/);

    // subprocess 模式不做 docker 根校验
    assert.doesNotThrow(() => createToolSandboxContext({ mode: "subprocess", binding: makeBinding(root, makePolicy(root)) }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M2：.git 是 symlink → 容器模式装配即拒", () => {
  const root = tmpRoot("p3-m2-sym-");
  const other = tmpRoot("p3-m2-sym-t-");
  try {
    symlinkSync(other, join(root, ".git"));
    const binding = makeBinding(root, makePolicy(root));
    assert.throws(() => createToolSandboxContext({ mode: "container", binding }), /protected entry is a symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("M3：`cmd &` 攥着 stdout 也不挂 exec，且被清扫", async () => {
  const root = tmpRoot("p3-m3-bg-");
  try {
    const ctx = subprocessCtx(root);
    const t0 = Date.now();
    const { out } = await runBash(ctx, "sleep 30 & echo started:$!", root);
    assert.ok(Date.now() - t0 < 4000, `exec should return promptly (${Date.now() - t0}ms)`);
    const pid = Number(out.trim().split(":")[1]);
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M3：setsid -f 脱离进程组的后台进程存活（诚实上限），但 exec 不挂", async (t) => {
  const root = tmpRoot("p3-m3-setsid-");
  try {
    const have = await runBash(subprocessCtx(root), "command -v setsid >/dev/null && echo yes || echo no", root);
    if (have.out.trim() !== "yes") {
      t.skip("setsid not available");
      return;
    }
    const ctx = subprocessCtx(root);
    const t0 = Date.now();
    await runBash(ctx, `setsid -f bash -c 'echo $$ > ${root}/pid; sleep 30' </dev/null`, root);
    assert.ok(Date.now() - t0 < 4000);
    await new Promise((r) => setTimeout(r, 300));
    const pid = Number(readFileSync(join(root, "pid"), "utf8").trim());
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, true, "文件头已声明：脱离进程组者清扫不到");
    process.kill(pid, "SIGKILL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("M3：未给 timeout 时用有限默认上限", async () => {
  const root = tmpRoot("p3-m3-deftimeout-");
  try {
    const ctx = createToolSandboxContext({
      mode: "subprocess",
      binding: makeBinding(root, makePolicy(root)),
      defaultTimeoutSec: 0.3,
    });
    assert.equal(createToolSandboxContext({ mode: "subprocess", binding: ctx.binding }).defaultTimeoutSec, 600);
    await assert.rejects(runBash(ctx, "sleep 20", root), /timeout:0\.3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("L3：硬链接写穿被拒（write/edit），外部文件不变；新文件与普通改写正常", async () => {
  const root = tmpRoot("p3-hl-");
  const outside = tmpRoot("p3-hl-out-");
  try {
    writeFileSync(join(outside, "victim.txt"), "ORIGINAL");
    const { linkSync } = await import("node:fs");
    linkSync(join(outside, "victim.txt"), join(root, "hl.txt"));
    const ctx = subprocessCtx(root);
    const write = createConfinedWriteOperations(ctx);
    const edit = createConfinedEditOperations(ctx);
    await assert.rejects(write.writeFile(join(root, "hl.txt"), "PWN"), /multiple hard links/);
    await assert.rejects(edit.writeFile(join(root, "hl.txt"), "PWN"), /multiple hard links/);
    assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "ORIGINAL");
    await write.writeFile(join(root, "fresh.txt"), "v1");
    await write.writeFile(join(root, "fresh.txt"), "v2");
    assert.equal(readFileSync(join(root, "fresh.txt"), "utf8"), "v2");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("L6：FIFO 读/写被拒且不挂起", async () => {
  const root = tmpRoot("p3-fifo-");
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("mkfifo", [join(root, "pipe")]);
    const ctx = subprocessCtx(root);
    const read = createConfinedReadOperations(ctx);
    const write = createConfinedWriteOperations(ctx);
    const t0 = Date.now();
    await assert.rejects(read.readFile(join(root, "pipe")), /not a regular file/);
    // 写 FIFO：无读端时 O_NONBLOCK 让 open 以 ENXIO 失败，而不是挂住宿主线程
    await assert.rejects(write.writeFile(join(root, "pipe"), "x"), /ENXIO|not a regular file/);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R2 nits：N-3 注册表复核跳过告警 / N-5 timeout 钳制 / dockerClientEnv / L4
// ---------------------------------------------------------------------------

test("N-3：会话缺 getToolDefinition 或名字未注册 → warn 且报告 registryUnconfirmed", () => {
  const root = tmpRoot("p3-n3-");
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => void warns.push(a.join(" "));
  try {
    const binding = makeBinding(root, makePolicy(root));
    const noMethod = fakeSession(["read"]);
    const r1 = installSealedToolSurfaceGuard(noMethod, { binding, covered: new Set(["read"]) });
    assert.deepEqual(r1.registryUnconfirmed, ["read"]);
    assert.equal(warns.length, 1);
    assert.match(warns[0]!, /无法用会话注册表复核 read/);

    const wrapped = wrapToolWithTaskPolicy(fakeTool("read"), { pinnedBinding: binding });
    const unregistered = { ...fakeSession(["read"]), getToolDefinition: () => undefined };
    const r2 = installSealedToolSurfaceGuard(unregistered, { binding, covered: new Set(["read"]) });
    assert.deepEqual(r2.registryUnconfirmed, ["read"]);
    assert.equal(warns.length, 2);

    // 已注册且已包装 → 不告警
    const confirmed = { ...fakeSession(["read"]), getToolDefinition: () => wrapped };
    const r3 = installSealedToolSurfaceGuard(confirmed, { binding, covered: new Set(["read"]) });
    assert.deepEqual(r3.registryUnconfirmed, []);
    assert.equal(warns.length, 2);
  } finally {
    console.warn = origWarn;
    rmSync(root, { recursive: true, force: true });
  }
});

test("N-5：超大 timeout 钳到 setTimeout 上限，不会被 Node 截成 1ms 立即超时", async () => {
  const root = tmpRoot("p3-n5-");
  try {
    const ctx = subprocessCtx(root);
    const t0 = Date.now();
    const { out, exitCode } = await runBash(ctx, "sleep 0.3; echo done", root, { timeout: 1e9 });
    assert.equal(exitCode, 0);
    assert.match(out, /done/);
    assert.ok(Date.now() - t0 >= 250, "命令应跑完而不是 1ms 内被判超时");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dockerClientEnv：只带 PATH + docker 连接变量；不带宿主密钥/其它变量", async () => {
  const { dockerClientEnv } = await import("../src/workflow/process-sandbox.js");
  const env = dockerClientEnv({
    PATH: "/x/bin",
    HOME: "/home/u",
    DOCKER_HOST: "unix:///run/user/1/docker.sock",
    DOCKER_CONFIG: "/c",
    DOCKER_CONTEXT: "ctx",
    DOCKER_TLS_VERIFY: "1",
    DOCKER_CERT_PATH: "/certs",
    XDG_RUNTIME_DIR: "/run/user/1",
    AWS_SECRET_ACCESS_KEY: "leak",
    GITHUB_TOKEN: "leak",
    MY_VAR: "x",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "DOCKER_CERT_PATH",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_HOST",
    "DOCKER_TLS_VERIFY",
    "HOME",
    "PATH",
    "XDG_RUNTIME_DIR",
  ]);
  assert.equal(env.PATH, "/x/bin");
  // 缺省：仅有 PATH 兜底，不凭空造 HOME/DOCKER_*
  const bare = dockerClientEnv({});
  assert.deepEqual(Object.keys(bare), ["PATH"]);
  assert.equal(bare.PATH, "/usr/bin:/bin");
});

test("L4：baseToolsOverride 的键与沙箱接管的名字重名 → 拒；无重名/缺省通过", async () => {
  const { assertBaseOverrideDoesNotShadowSandbox } = await import("../src/policy/index.js");
  assert.doesNotThrow(() => assertBaseOverrideDoesNotShadowSandbox(undefined));
  assert.doesNotThrow(() => assertBaseOverrideDoesNotShadowSandbox({ grep: {}, my_tool: {} }));
  for (const name of ["bash", "read", "write", "edit"]) {
    assert.throws(
      () => assertBaseOverrideDoesNotShadowSandbox({ [name]: {} }),
      /session\.baseToolsOverride provides tool .* bypass the tool sandbox/,
      name,
    );
  }
});

// ---------------------------------------------------------------------------
// 真 docker 之后补的缺口（N-1 / N-2 / N-7 / isSensitivePath / kill+rm）
// ---------------------------------------------------------------------------

test("N-1：容器根黑名单按前缀 + HOME 敏感子目录 + symlink 根（不再只是精确匹配）", () => {
  const root = tmpRoot("p3-n1-");
  try {
    const ctx = createToolSandboxContext({ mode: "subprocess", binding: makeBinding(root, makePolicy(root)) });
    const mounts = (w: string) => () => computeContainerMounts({ ...ctx, readRoots: [], writeRoots: [w] });
    for (const bad of ["/etc/ssh", "/usr/local/lib", "/var/lib/docker", "/var/run/x", "/proc/1", "/sys/fs/cgroup", "/root/proj", "/run/user/1000", "/boot/efi", "/dev/shm"]) {
      assert.throws(mounts(bad), /forbidden system path/, bad);
    }
    for (const bad of ["/", "/home", "/var", "/opt", "/srv"]) assert.throws(mounts(bad), /too broad/, bad);
    const home = realpathSync(process.env.HOME ?? "/root");
    for (const sub of [".ssh", ".aws", ".gnupg", ".config/gh", ".docker", ".kube"]) {
      assert.throws(mounts(join(home, sub, "x")), /sensitive HOME|HOME/, sub);
    }
    // 普通项目路径放行
    assert.doesNotThrow(mounts(root));

    // symlink 根拒绝；中间段 symlink 经 realpath 后放行
    const real = tmpRoot("p3-n1-real-");
    const parent = tmpRoot("p3-n1-parent-");
    try {
      symlinkSync(real, join(parent, "linkroot"));
      const b = makeBinding(parent, makePolicy(root, { fs: { readRoot: [join(parent, "linkroot")], writeRoot: [join(parent, "linkroot")], worktreeRequired: false } }));
      assert.throws(() => createToolSandboxContext({ mode: "container", binding: b }), /root is a symlink/);
    } finally {
      rmSync(real, { recursive: true, force: true });
      rmSync(parent, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("N-2：嵌套 .git/.husky/.githooks 被发现并叠只读；不进 node_modules/.git；嵌套 symlink 拒", () => {
  const root = tmpRoot("p3-n2-");
  try {
    mkdirSync(join(root, "a", "b", ".githooks"), { recursive: true });
    mkdirSync(join(root, "sub", ".git", "hooks"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg", ".git"), { recursive: true });
    mkdirSync(join(root, ".git", "modules", "m", ".git"), { recursive: true });
    const found = findProtectedEntries(root).sort();
    assert.deepEqual(found, [join(root, ".git"), join(root, "a/b/.githooks"), join(root, "sub/.git")].sort());
    // 深度上限外不扫（诚实上限）
    let deep = root;
    for (let i = 0; i < 8; i++) deep = join(deep, `d${i}`);
    mkdirSync(join(deep, ".git"), { recursive: true });
    assert.ok(!findProtectedEntries(root).includes(join(deep, ".git")));
    // 嵌套的 .git 是 symlink → fail-closed
    symlinkSync(root, join(root, "a", ".git"));
    assert.throws(() => findProtectedEntries(root), /protected entry is a symlink/);
    const binding = makeBinding(root, makePolicy(root));
    assert.throws(() => createToolSandboxContext({ mode: "container", binding }), /protected entry is a symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("N-7：沙箱模式下 grep/find/ls（宿主 rg/fd/readdir）不放行；其它名字不受影响", () => {
  const t = (name: string) => ({ name });
  assert.throws(() => assertNoUnconfinedHostFsTools([t("grep")], "opts.tools"), /grep.*without realpath confinement/);
  assert.throws(() => assertNoUnconfinedHostFsTools([t("read"), t("find")], "opts.tools"), /find/);
  assert.throws(() => assertNoUnconfinedHostFsTools([t("ls")], "systemTools"), /ls/);
  assert.doesNotThrow(() => assertNoUnconfinedHostFsTools([t("read"), t("my_tool")], "opts.tools"));
  assert.doesNotThrow(() => assertNoUnconfinedHostFsTools(undefined, "opts.tools"));
});

test("isSensitivePath：.git/config、.git/hooks、.npmrc、id_rsa*、.aws/credentials、.ssh、.netrc 都拒；普通文件不误伤", () => {
  const cwd = "/work/proj";
  for (const p of [
    ".git/config",
    "/work/proj/.git/config",
    "sub/.git/config",
    ".git/hooks/pre-commit",
    "/work/proj/.git/hooks",
    ".npmrc",
    "pkg/.npmrc",
    "id_rsa",
    "keys/id_rsa.old",
    "id_rsa.pem",
    "id_rsa-backup",
    "keys/id_ed25519_github",
    "id_ed25519_work",
    "id_ed25519-prod",
    "id_rsa_github",
    "id_rsa2",
    "id_rsa_2",
    "id_ecdsa_sk",
    "id_ed25519_sk",
    "id_dsa",
    "id_rsa~",
    "id_rsa_test.go",
    "ID_RSA",
    "id_ed25519",
    "~/.aws/credentials",
    "/home/u/.aws/credentials",
    ".ssh/authorized_keys",
    "/home/u/.ssh",
    ".netrc",
    ".git-credentials",
    "HEAD:.git/config",
  ]) {
    assert.equal(isSensitivePath(p, cwd), true, p);
  }
  for (const p of ["src/index.ts", ".gitignore", ".github/workflows/ci.yml", "docs/git/config.md", "my.git/configure", "id_rsa.pub", "keys/id_ed25519.pub", "id_ed25519_github.pub", "id_ecdsa_sk.pub", "idea.txt", "ids.ts", "README.md"]) {
    assert.equal(isSensitivePath(p, cwd), false, p);
  }
});

test("dockerKillAndRm：先 kill，再 inspect→rm -f 退避重试到容器消失（有上限）", async () => {
  const calls: string[][] = [];
  let inspects = 0;
  const spawnFn = ((_cmd: string, args: string[]) => {
    calls.push(args);
    const ee = new EventEmitter() as EventEmitter & { kill?: () => void };
    setImmediate(() => {
      if (args[0] === "container") {
        inspects++;
        ee.emit("close", inspects < 3 ? 0 : 1); // 前两次还在（Removal In Progress / 迟到的 create）
      } else ee.emit("close", 0);
    });
    return ee;
  }) as never;
  await dockerKillAndRm(spawnFn, "dw-x", 3000);
  assert.deepEqual(calls[0], ["kill", "dw-x"]);
  assert.deepEqual(calls.slice(1, 3), [["container", "inspect", "dw-x"], ["rm", "-f", "dw-x"]]);
  assert.equal(inspects, 3);
  assert.equal(calls.filter((c) => c[0] === "rm").length, 2, "仍在就继续 rm -f");
  assert.equal(calls[calls.length - 1]![0], "container");

  // 容器一直在 → 有上限地返回而不是死等
  const stuck = ((_c: string, args: string[]) => {
    const ee = new EventEmitter();
    setImmediate(() => ee.emit("close", 0));
    return ee;
  }) as never;
  const t0 = Date.now();
  await dockerEnsureGone(stuck, "dw-y", 600);
  assert.ok(Date.now() - t0 < 3000);
});

test("编排容器启动规格带隔离旗标与 --name（可按名 kill）", () => {
  const spec = buildContainerLaunchSpec({ hostEntry: "/r/dist/script-subprocess.js", hostCwd: "/r", repoRoot: "/r", image: "img:1" });
  const joined = spec.args.join(" ");
  assert.match(spec.name, /^dw-orch-/);
  assert.match(joined, new RegExp(`--name ${spec.name}`));
  for (const re of [/--cap-drop ALL/, /--security-opt no-new-privileges/, /--read-only/, /--pids-limit 512/, /--memory 2g/, /--cpus 2/, /--ipc none/, /--network none/, /--pull=never/, /-v \/r:\/r:ro/]) {
    assert.match(joined, re);
  }
  assert.ok(!spec.args.some((a) => /:rw$/.test(a)));
  // N-3：覆盖镜像 ENTRYPOINT，入口是 node 本身，镜像名之后只剩脚本路径
  const ei = spec.args.indexOf("--entrypoint");
  assert.ok(ei > 0 && spec.args[ei + 1] === "node");
  assert.deepEqual(spec.args.slice(spec.args.indexOf("img:1")), ["img:1", "/r/dist/script-subprocess.js"]);
});

test("R3 L-1：宿主 write/edit/mkdir 不得进 .git/.husky/.githooks（任意深度，含 .git/modules/**）；普通路径与根本身带这些段不受影响", async () => {
  const root = tmpRoot("p3-l1-");
  try {
    const binding = makeBinding(root, makePolicy(root));
    const ctx = createToolSandboxContext({ mode: "subprocess", binding });
    const write = createConfinedWriteOperations(ctx);
    const edit = createConfinedEditOperations(ctx);
    for (const rel of [".husky/pre-commit", ".githooks/pre-push", ".git/config", ".git/modules/sub/hooks/pre-commit", "pkg/.git/hooks/x", "a/.husky/b/c"]) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      await assert.rejects(() => write.writeFile(join(root, rel), "x"), /host-executed hook\/config dir|sensitive path/, rel);
      await assert.rejects(() => edit.writeFile(join(root, rel), "x"), /host-executed hook\/config dir|sensitive path/, rel);
    }
    await assert.rejects(() => write.mkdir(join(root, ".husky", "new")), /host-executed/);
    await write.writeFile(join(root, "src.ts"), "ok");
    await write.writeFile(join(root, ".gitignore"), "ok");
    assert.equal(readFileSync(join(root, "src.ts"), "utf8"), "ok");

    // 根本身位于带 .git 段的目录里：只看根以下的段，仍可写
    const nested = join(root, ".git-holder-not-exact");
    mkdirSync(nested, { recursive: true });
    const inner = createToolSandboxContext({ mode: "subprocess", binding: makeBinding(nested, makePolicy(nested)) });
    await createConfinedWriteOperations(inner).writeFile(join(nested, "f.txt"), "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R3 L-2：扫描遇到读不了的目录 fail-closed（同步/异步一致）；mount 根必须已存在", async () => {
  const root = tmpRoot("p3-l2-");
  const locked = join(root, "locked");
  try {
    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0o000);
    if (process.getuid?.() !== 0) {
      assert.throws(() => findProtectedEntries(root), /unreadable|cannot scan|EACCES/i);
      await assert.rejects(() => findProtectedEntriesAsync(root), /unreadable|cannot scan|EACCES/i);
    }
    chmodSync(locked, 0o755);
    assert.deepEqual(findProtectedEntries(root), []);
    assert.deepEqual(await findProtectedEntriesAsync(root), []);

    const binding = makeBinding(root, makePolicy(root));
    const ctx = createToolSandboxContext({ mode: "container", binding, image: "img:1" });
    const missing = join(root, "no-such-dir");
    assert.throws(() => computeContainerMounts({ ...ctx, readRoots: [], writeRoots: [missing] }), /does not exist/);
    const file = join(root, "afile");
    writeFileSync(file, "x");
    assert.throws(() => computeContainerMounts({ ...ctx, readRoots: [], writeRoots: [file] }), /not a directory/);
    assert.ok((await computeContainerMountsAsync({ ...ctx, readRoots: [], writeRoots: [root] })).length >= 1);
  } finally {
    try {
      chmodSync(locked, 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("R4 L-8：段匹配大小写不敏感（.GIT / .Husky / .GitHooks）", async () => {
  const root = tmpRoot("p3-l8-");
  try {
    const ctx = createToolSandboxContext({ mode: "subprocess", binding: makeBinding(root, makePolicy(root)) });
    const write = createConfinedWriteOperations(ctx);
    for (const rel of ["sub/.GIT/x", "a/.Husky/pre-commit", "b/.GitHooks/h"]) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      await assert.rejects(() => write.writeFile(join(root, rel), "x"), /host-executed hook\/config dir|sensitive path/, rel);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R4 L-5：扫描/叠加 fail-closed 的报错点名路径并带修复提示", async () => {
  const root = tmpRoot("p3-l5-");
  const locked = join(root, "locked");
  try {
    mkdirSync(join(root, "s"), { recursive: true });
    symlinkSync("/nonexistent", join(root, "s", ".git"));
    assert.throws(() => findProtectedEntries(root), (e: Error) => e.message.includes(join(root, "s", ".git")) && /Fix:/.test(e.message));
    await assert.rejects(() => findProtectedEntriesAsync(root), (e: Error) => e.message.includes(join(root, "s", ".git")) && /Fix:/.test(e.message));
    rmSync(join(root, "s"), { recursive: true });

    mkdirSync(join(locked, "inner"), { recursive: true });
    chmodSync(locked, 0o000);
    if (process.getuid?.() !== 0) {
      await assert.rejects(() => findProtectedEntriesAsync(root), (e: Error) => e.message.includes(locked) && /Fix:/.test(e.message));
    }
    chmodSync(locked, 0o755);

    const ctx = createToolSandboxContext({ mode: "container", binding: makeBinding(root, makePolicy(root)), image: "img:1" });
    const bad = join(root, "a,b", ".git");
    mkdirSync(bad, { recursive: true });
    assert.throws(
      () => computeContainerMounts(ctx, [bad]),
      (e: Error) => e.message.includes("a,b") && /Fix:/.test(e.message),
    );
  } finally {
    try {
      chmodSync(locked, 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("R4 L-9：清理放弃 / daemon 不可用时 console.warn（同名只一次），而不是静默", async () => {
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => {
    warns.push(a.join(" "));
  };
  try {
    // 容器一直在 → 超限放弃，告警一次（两轮收尾同名也只一次）
    const stuck = ((_c: string, _args: string[]) => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("close", 0));
      return ee;
    }) as never;
    await dockerEnsureGone(stuck, "dw-warn-a", 300);
    await dockerEnsureGone(stuck, "dw-warn-a", 300);
    assert.equal(warns.filter((w) => w.includes("dw-warn-a")).length, 1, warns.join("|"));
    assert.match(warns[0]!, /可能残留容器/);

    // daemon 连不上（inspect 非 0 且 stderr 不是 No such）→ 告警；No such → 静默
    const mkSpawn = (stderrText: string) =>
      ((_c: string, _args: string[]) => {
        const ee = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
        ee.stderr = new EventEmitter();
        setImmediate(() => {
          ee.stderr.emit("data", Buffer.from(stderrText));
          ee.emit("close", 1);
        });
        return ee;
      }) as never;
    await dockerEnsureGone(mkSpawn("Cannot connect to the Docker daemon at unix:///x"), "dw-warn-b", 300);
    assert.equal(warns.filter((w) => w.includes("dw-warn-b")).length, 1);
    await dockerEnsureGone(mkSpawn("Error: No such container: dw-warn-c"), "dw-warn-c", 300);
    assert.equal(warns.filter((w) => w.includes("dw-warn-c")).length, 0);
  } finally {
    console.warn = origWarn;
  }
});
