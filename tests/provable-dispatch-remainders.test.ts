/**
 * Provable Dispatch remainders：真 loader 探测 + P2 沙箱骨架。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPolicyGateLoadedByHostLoader,
  resolvePolicyGateExtensionPath,
} from "../src/sealed-tool-policy/index.js";
import {
  assertOrchestratorSandboxMode,
  buildOrchestratorSandboxPlan,
  resolveOrchestratorSandboxMode,
  runSubprocessIsolationProbe,
} from "../src/workflow/process-sandbox.js";
import { WorkflowError } from "../src/infra/runtime/errors.js";

test("loader-probe: host discoverAndLoadExtensions registers tool_call on real gate", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-loader-"));
  try {
    const gate = resolvePolicyGateExtensionPath();
    const loaded = await assertPolicyGateLoadedByHostLoader({ cwd, gatePath: gate });
    assert.equal(loaded.gatePath, gate);
    assert.ok(loaded.handlerEvents.includes("tool_call"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("loader-probe: missing gate path fail-closed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-loader-miss-"));
  try {
    await assert.rejects(
      async () =>
        assertPolicyGateLoadedByHostLoader({
          cwd,
          gatePath: join(cwd, "no-such-policy-gate.ts"),
        }),
      (err: unknown) => err instanceof WorkflowError && /host loader|fail-closed|policy-gate/i.test(err.message),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("loader-probe: evil file without tool_call fail-closed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-loader-evil-"));
  try {
    const evil = join(cwd, "evil-policy-gate.ts");
    writeFileSync(evil, "export default function (_pi: unknown) { /* no handlers */ }\n", "utf8");
    await assert.rejects(
      async () => assertPolicyGateLoadedByHostLoader({ cwd, gatePath: evil }),
      (err: unknown) =>
        err instanceof WorkflowError && /tool_call handler missing|fail-closed/i.test(err.message),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P2: resolveOrchestratorSandboxMode", () => {
  assert.equal(resolveOrchestratorSandboxMode({}), "worker");
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "worker" }), "worker");
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "subprocess" }), "subprocess");
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "process" }), "subprocess");
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "container" }), "container");
  assert.equal(resolveOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "docker" }), "container");
});

test("P2: subprocess isolation probe strips parent secret env", async () => {
  const prev = process.env.DW_PROBE_SECRET;
  process.env.DW_PROBE_SECRET = "should-not-leak";
  try {
    const r = await runSubprocessIsolationProbe();
    assert.equal(r.ok, true);
    assert.match(r.stdout, /"ok":true/);
  } finally {
    if (prev === undefined) delete process.env.DW_PROBE_SECRET;
    else process.env.DW_PROBE_SECRET = prev;
  }
});

test("P2: worker mode assert passes; subprocess wires (P2.1)", async () => {
  const plan = await assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "worker" });
  assert.equal(plan.requested, "worker");
  assert.equal(plan.effectiveWired, "worker");
  assert.ok(plan.limits.length >= 1);

  const sub = await assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "subprocess" });
  assert.equal(sub.effectiveWired, "subprocess");
});


/** 测试要的是「docker 不可用」：把 daemon 指到不存在的 socket，机器上装没装 docker 都成立。 */
async function withUnreachableDocker<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = "unix:///nonexistent/dw-test-docker.sock";
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = saved;
  }
}

test("P2: container mode assert refuses without docker (no silent worker)", async () => {
  await withUnreachableDocker(async () => {
    await assert.rejects(
      async () => assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "container" }),
      (err: unknown) =>
        err instanceof WorkflowError &&
        /docker unavailable|Refusing silent downgrade/i.test(err.message),
    );
    await assert.rejects(
      async () => assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "docker" }),
      (err: unknown) =>
        err instanceof WorkflowError &&
        /docker unavailable|Refusing silent downgrade/i.test(err.message),
    );
  });
});

test("P2: buildOrchestratorSandboxPlan exposes capabilities", async () => {
  const plan = await buildOrchestratorSandboxPlan({ DW_ORCHESTRATOR_SANDBOX: "worker" });
  assert.equal(plan.capabilities.canFork, true);
  assert.equal(typeof plan.capabilities.dockerAvailable, "boolean");
});
