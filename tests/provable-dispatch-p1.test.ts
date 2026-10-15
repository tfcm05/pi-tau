/**
 * Provable Dispatch P1：bash 硬化 / HMAC / waitForSignal / Studio 投影 / scriptRev confirm。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertScriptRevOrConfirm,
  commandSubstTouchesSensitive,
  evaluateToolCall,
  extractBashPaths,
  hasUnresolvedPathIndirection,
  signPolicyDenied,
  verifyPolicyDenied,
  appendPolicyDenied,
  readPolicyDenied,
  type TaskPolicy,
} from "../src/policy/index.js";
import { buildStudioProjection } from "../src/ui/navigator/studio.js";
import { clearRunSignalBus, createWaitForSignal, deliverRunSignal } from "../src/workflow/signal.js";
import { workflowProjectPaths } from "../src/infra/persistence/paths.js";
import { WorkflowError } from "../src/infra/runtime/errors.js";

const basePolicy = (cwd: string): TaskPolicy => ({
  taskKey: "t0",
  cardId: "card-p1",
  tools: { allow: [], deny: [] },
  fs: { readRoot: [cwd], writeRoot: [cwd], worktreeRequired: true },
  net: { mode: "deny" },
  bash: "worktree-only",
});

test("P1-A: extractBashPaths strips trailing ) from $(cat .env)", () => {
  const paths = extractBashPaths("export $(cat .env)");
  assert.ok(paths.some((p) => p === ".env" || p.endsWith("/.env")), `paths=${JSON.stringify(paths)}`);
});

test("P1-A: commandSubstTouchesSensitive blocks export $(cat .env)", () => {
  const cwd = "/tmp/project";
  assert.equal(commandSubstTouchesSensitive("export $(cat .env)", cwd), true);
  assert.equal(commandSubstTouchesSensitive("echo $(pwd)", cwd), false);
});

test("P1-A: git show HEAD:.env / blob paths blocked", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-git-"));
  try {
    const policy = basePolicy(cwd);
    for (const cmd of ["git show HEAD:.env", "git show main:.env", "git show origin/main:path/.env"]) {
      const d = evaluateToolCall(policy, {
        toolName: "bash",
        input: { command: cmd },
        cwd,
        projectRoot: cwd,
      });
      assert.equal(d.allow, false, cmd);
      assert.match(d.reason, /sensitive/i, `${cmd} → ${d.reason}`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-A: unresolved $var / ANSI-C fail-closed under worktree-only", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-var-"));
  try {
    const policy = basePolicy(cwd);
    assert.equal(hasUnresolvedPathIndirection("cat $f"), true);
    assert.equal(hasUnresolvedPathIndirection("cat ${f}"), true);
    assert.equal(hasUnresolvedPathIndirection("cat $'\\x2eenv'"), true);
    assert.equal(hasUnresolvedPathIndirection("echo $PATH"), false);
    assert.equal(hasUnresolvedPathIndirection("cat $HOME/.ssh/id_rsa"), false); // HOME 展开路径另闸

    for (const cmd of ["f=.env; cat $f", "cat $f", "cat $'\\x2eenv'"]) {
      const d = evaluateToolCall(policy, {
        toolName: "bash",
        input: { command: cmd },
        cwd,
        projectRoot: cwd,
      });
      assert.equal(d.allow, false, cmd);
      assert.match(d.reason, /indirection|ANSI-C|sensitive/i, `${cmd} → ${d.reason}`);
    }

    // 回归：字面量 cat .env 仍拦
    const lit = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: "cat .env" },
      cwd,
      projectRoot: cwd,
    });
    assert.equal(lit.allow, false);
    assert.match(lit.reason, /sensitive/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-A: export $(cat .env) evaluateToolCall blocks", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-subst-"));
  try {
    const policy = basePolicy(cwd);
    const d = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: "export $(cat .env)" },
      cwd,
      projectRoot: cwd,
    });
    assert.equal(d.allow, false);
    assert.match(d.reason, /sensitive|substitution/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1 HMAC: sign + verify; tamper → bad", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-hmac-"));
  try {
    const ev = signPolicyDenied(cwd, {
      type: "policy.denied",
      capsuleId: "00000000-0000-4000-8000-000000000001",
      taskKey: "t0",
      cardId: "card-p1",
      reason: "test",
      toolName: "bash",
      at: new Date().toISOString(),
    });
    assert.ok(ev.hmac && ev.hmac.length === 64);
    assert.equal(verifyPolicyDenied(cwd, ev), "ok");
    const tampered = { ...ev, reason: "tampered" };
    assert.equal(verifyPolicyDenied(cwd, tampered), "bad");
    const { hmac: _, ...unsigned } = ev;
    assert.equal(verifyPolicyDenied(cwd, unsigned), "missing");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1 sidecar + studio projection surfaces denied + hmac", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-studio-"));
  try {
    const signed = signPolicyDenied(cwd, {
      type: "policy.denied",
      capsuleId: "00000000-0000-4000-8000-000000000002",
      taskKey: "research",
      cardId: "card-studio",
      reason: "bash: sensitive path blocked (.env)",
      toolName: "bash",
      at: "2026-10-15T00:00:00.000Z",
    });
    const runsDir = workflowProjectPaths(cwd).runsDir;
    mkdirSync(runsDir, { recursive: true });
    const fs = { appendFileSync, existsSync, readFileSync } as Parameters<typeof appendPolicyDenied>[0];
    const wrote = appendPolicyDenied(fs, runsDir, "run-studio-1", signed);
    assert.equal(wrote, true);
    const read = readPolicyDenied(fs, runsDir, "run-studio-1");
    assert.equal(read.length, 1);

    const studio = buildStudioProjection({
      cwd,
      run: {
        runId: "run-studio-1",
        workflowName: "demo",
        status: "failed",
        logs: [`policy.denied [${signed.cardId}] task=${signed.taskKey} bash: ${signed.reason}`],
        agents: [],
        tokenUsage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 } as never,
        phases: ["attack"],
        script: "",
        startedAt: "",
        updatedAt: "",
      } as never,
    });
    assert.ok(studio.denied.length >= 1);
    assert.ok(studio.timeline.some((e) => e.kind === "policy.denied" && e.cardId === "card-studio"));
    assert.ok(studio.timeline.some((e) => e.kind === "policy.denied" && e.hmacStatus === "ok"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1 waitForSignal: deliver wakes waiter; not Pi waitForEvent", async () => {
  const runId = "run-signal-1";
  clearRunSignalBus(runId);
  const wait = createWaitForSignal(runId, () => {});
  const pending = wait("pr-merged", { timeoutMs: 2000 });
  setTimeout(() => deliverRunSignal(runId, "pr-merged", { ok: true }), 20);
  const got = await pending;
  assert.equal(got.name, "pr-merged");
  assert.deepEqual(got.payload, { ok: true });
  clearRunSignalBus(runId);
});

test("P1 waitForSignal: buffered deliver before wait", async () => {
  const runId = "run-signal-2";
  clearRunSignalBus(runId);
  deliverRunSignal(runId, "ci", { status: "green" });
  const wait = createWaitForSignal(runId, () => {});
  const got = await wait("ci");
  assert.equal(got.name, "ci");
  clearRunSignalBus(runId);
});

test("P1 scriptRev confirm: accept continues; reject throws", async () => {
  await assertScriptRevOrConfirm({
    runScript: "export const meta = { name: 'a', description: 'b' };\n",
    expectedSha256: "deadbeef",
    confirm: async () => true,
  });
  await assert.rejects(
    () =>
      assertScriptRevOrConfirm({
        runScript: "export const meta = { name: 'a', description: 'b' };\n",
        expectedSha256: "deadbeef",
        confirm: async () => false,
      }),
    (err: unknown) => err instanceof WorkflowError && /不一致/.test(err.message),
  );
});
