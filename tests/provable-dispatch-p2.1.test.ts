/**
 * Provable Dispatch P2.1：真实 subprocess 编排 + container 接线/fail-closed。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertOrchestratorSandboxMode,
  buildContainerLaunchSpec,
  buildOrchestratorChildEnv,
  resolveOrchestratorSandboxMode,
  resolveRepoRootFromModule,
  resolveScriptSubprocessEntry,
  runSubprocessIsolationProbe,
} from "../src/workflow/process-sandbox.js";
import { runWorkflow } from "../src/workflow/index.js";
import { WorkflowError } from "../src/infra/runtime/errors.js";
import { fileURLToPath } from "node:url";

test("P2.1: child env strips probe secret and orchestrator mode", () => {
  const env = buildOrchestratorChildEnv({
    PATH: "/usr/bin",
    HOME: "/tmp",
    DW_PROBE_SECRET: "leak-me",
    DW_ORCHESTRATOR_SANDBOX: "subprocess",
    OPENAI_API_KEY: "sk-test",
    LANG: "C",
  });
  assert.equal(env.DW_PROBE_SECRET, undefined);
  assert.equal(env.DW_ORCHESTRATOR_SANDBOX, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.LANG, "C");
});

test("P2.1: isolation probe still strips parent secret", async () => {
  const prev = process.env.DW_PROBE_SECRET;
  process.env.DW_PROBE_SECRET = "should-not-leak";
  try {
    const r = await runSubprocessIsolationProbe();
    assert.equal(r.ok, true);
  } finally {
    if (prev === undefined) delete process.env.DW_PROBE_SECRET;
    else process.env.DW_PROBE_SECRET = prev;
  }
});

test("P2.1: assert subprocess wires (no refuse-after-probe)", async () => {
  const plan = await assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "subprocess" });
  assert.equal(plan.requested, "subprocess");
  assert.equal(plan.effectiveWired, "subprocess");
});

test("P2.1: assert container fail-closed without docker (no worker downgrade)", async () => {
  const saved = process.env.DOCKER_HOST;
  // 测试要的是「docker 不可用」：daemon 指到不存在的 socket，机器上装没装 docker 都成立。
  process.env.DOCKER_HOST = "unix:///nonexistent/dw-test-docker.sock";
  try {
    await assert.rejects(
      async () => assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "container" }),
      (err: unknown) =>
        err instanceof WorkflowError &&
        /docker unavailable|Refusing silent downgrade/i.test(err.message) &&
        !/not wired yet/i.test(err.message),
    );
  } finally {
    if (saved === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = saved;
  }
});

test("P2.1: container launch spec uses stdio transport and no network", () => {
  const entry = fileURLToPath(resolveScriptSubprocessEntry());
  const spec = buildContainerLaunchSpec({
    hostEntry: entry,
    hostCwd: "/work",
    repoRoot: resolveRepoRootFromModule(),
    image: "node:20-bookworm-slim",
  });
  assert.equal(spec.command, "docker");
  assert.ok(spec.args.includes("--network"));
  assert.ok(spec.args.includes("none"));
  assert.ok(spec.args.includes("--pull=never"));
  assert.ok(spec.args.includes("DW_SANDBOX_TRANSPORT=stdio"));
  assert.ok(spec.args.includes(entry));
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "docker" }), "container");
});

test("P2.1: runWorkflow under subprocess returns script value", async () => {
  const prev = process.env.DW_ORCHESTRATOR_SANDBOX;
  process.env.DW_ORCHESTRATOR_SANDBOX = "subprocess";
  try {
    const { result } = await runWorkflow<{ n: number; modeHint: string }>(
      `export const meta = { name: "p21_sub", description: "subprocess sandbox" }
       const spent = budget.spent()
       return { n: 40 + 2, modeHint: typeof spent === "number" ? "budget-ok" : "budget-bad" }
      `,
      { persistLogs: false },
    );
    assert.equal(result.n, 42);
    assert.equal(result.modeHint, "budget-ok");
  } finally {
    if (prev === undefined) delete process.env.DW_ORCHESTRATOR_SANDBOX;
    else process.env.DW_ORCHESTRATOR_SANDBOX = prev;
  }
});

test("P2.1: runWorkflow subprocess agent RPC round-trip", async () => {
  const prev = process.env.DW_ORCHESTRATOR_SANDBOX;
  process.env.DW_ORCHESTRATOR_SANDBOX = "subprocess";
  try {
    const { result } = await runWorkflow<{ echo: string }>(
      `export const meta = { name: "p21_rpc", description: "subprocess rpc" }
       const echo = await agent("hello-sub", { label: "a" })
       return { echo }
      `,
      {
        persistLogs: false,
        agent: { async run(prompt: string) { return `R:${prompt}`; } },
      },
    );
    assert.equal(result.echo, "R:hello-sub");
  } finally {
    if (prev === undefined) delete process.env.DW_ORCHESTRATOR_SANDBOX;
    else process.env.DW_ORCHESTRATOR_SANDBOX = prev;
  }
});

test("P2.1: worker mode still default", async () => {
  const prev = process.env.DW_ORCHESTRATOR_SANDBOX;
  delete process.env.DW_ORCHESTRATOR_SANDBOX;
  try {
    const { result } = await runWorkflow<number>(
      `export const meta = { name: "p21_worker", description: "default worker" }
       return 7
      `,
      { persistLogs: false },
    );
    assert.equal(result, 7);
  } finally {
    if (prev !== undefined) process.env.DW_ORCHESTRATOR_SANDBOX = prev;
  }
});
