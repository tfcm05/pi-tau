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
  loadJournalHmacKey,
  type TaskPolicy,
} from "../src/sealed-tool-policy/index.js";
import {
  buildStudioProjection,
  runHasPolicyDenied,
  latestVerifiedDeniedCardId,
} from "../src/ui/navigator/studio.js";
import {
  clearRunSignalBus,
  createWaitForSignal,
  deliverRunSignal,
  hasRunSignalBus,
  signalBusCount,
  normalizeSignalPayload,
  MAX_SIGNAL_PAYLOAD_BYTES,
} from "../src/workflow/signal.js";
import { createWorkflowControlTool } from "../src/commands/tools/control.js";
import type { WorkflowManager } from "../src/manager/index.js";
import type { PersistedRunState, RunStatus } from "../src/infra/persistence/run.js";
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
    assert.ok(studio.timeline.some((e) => e.kind === "policy.denied" && e.cardId === "card-studio" && e.hmacStatus === "ok"));
    // matching log prefix deduped against sidecar — no duplicate claim row
    assert.equal(studio.timeline.filter((e) => e.kind === "policy.denied.claim").length, 0);
    assert.equal(runHasPolicyDenied(cwd, "run-studio-1", studio.timeline.map((e) => e.label)), true);
    assert.equal(latestVerifiedDeniedCardId(cwd, "run-studio-1"), "card-studio");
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


test("P1-H3: bash|sh|zsh -c with $var / ANSI-C / $( denied under worktree-only", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-bashc-"));
  try {
    const policy = basePolicy(cwd);
    for (const cmd of [
      'bash -c "cat $f"',
      "bash -c 'cat $f'",
      'sh -c "cat $f"',
      'zsh -c "cat ${f}"',
      "bash -c \"cat $'\\x2eenv'\"",
      'bash -c "export $(cat .env)"',
    ]) {
      assert.equal(hasUnresolvedPathIndirection(cmd), true, `indir ${cmd}`);
      const d = evaluateToolCall(policy, {
        toolName: "bash",
        input: { command: cmd },
        cwd,
        projectRoot: cwd,
      });
      assert.equal(d.allow, false, cmd);
      assert.match(d.reason, /indirection|ANSI-C|sensitive|escape|substitution|blocked/i, `${cmd} → ${d.reason}`);
    }
    // literal shell -c without indirection still blocked by WORKTREE_BASH_BAD (python -c peer)
    const plain = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: 'bash -c "echo hello"' },
      cwd,
      projectRoot: cwd,
    });
    assert.equal(plain.allow, false);
    assert.match(plain.reason, /escape|blocked|indirection/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("P1.1: shell -c wrappers (-lc / flags / abs path / dash) deny $var under worktree-only", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1.1-bashc-"));
  try {
    const policy = basePolicy(cwd);
    const wrappers = [
      'bash -lc "cat $f"',
      "bash -lc 'cat $f'",
      'bash --login -c "cat $f"',
      'bash --noprofile -c "cat $f"',
      'bash --norc -c "cat $f"',
      'bash --noprofile --norc -c "cat $f"',
      'bash -l -c "cat $f"',
      '/bin/bash -c "cat $f"',
      '/usr/bin/bash -c "cat $f"',
      '/bin/bash -lc "cat $f"',
      '/usr/bin/bash --noprofile -c "cat ${f}"',
      "dash -c 'cat $f'",
      '/bin/dash -c "cat $f"',
      'env bash -lc "cat $f"',
      'env /bin/bash -c "cat $f"',
      'sh -lc "cat $f"',
      "bash -cl 'cat $f'",
    ];
    for (const cmd of wrappers) {
      assert.equal(hasUnresolvedPathIndirection(cmd), true, `indir ${cmd}`);
      const d = evaluateToolCall(policy, {
        toolName: "bash",
        input: { command: cmd },
        cwd,
        projectRoot: cwd,
      });
      assert.equal(d.allow, false, cmd);
      assert.match(
        d.reason,
        /indirection|ANSI-C|sensitive|escape|substitution|blocked/i,
        `${cmd} → ${d.reason}`,
      );
    }
    // plain -lc without $ still blocked by WORKTREE_BASH_BAD
    const plain = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: 'bash -lc "echo hello"' },
      cwd,
      projectRoot: cwd,
    });
    assert.equal(plain.allow, false);
    assert.match(plain.reason, /escape|blocked|indirection/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1.2: value flags / ash|ksh / relative ./bash / command|exec prefix deny $var", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1.2-bashc-"));
  try {
    const policy = basePolicy(cwd);
    const wrappers = [
      'bash -o errexit -c "cat $f"',
      'bash -O extglob -c "cat $f"',
      'bash +O extglob -c "cat $f"',
      'bash +o errexit -c "cat $f"',
      'bash --rcfile /tmp/x -c "cat $f"',
      'bash --init-file /tmp/y -c "cat ${f}"',
      'bash --rcfile=/tmp/z -c "cat $f"',
      'ash -c "cat $f"',
      'ksh -c "cat $f"',
      'busybox ash -c "cat $f"',
      './bash -c "cat $f"',
      '../bin/bash -c "cat $f"',
      './bin/sh -c "cat $f"',
      'command bash -c "cat $f"',
      'command -p bash -c "cat $f"',
      'exec bash -c "cat $f"',
      'builtin bash -c "cat $f"',
      'env ./bash -o errexit -c "cat $f"',
      '/bin/bash -o pipefail --rcfile /tmp/r -c "cat $f"',
    ];
    for (const cmd of wrappers) {
      assert.equal(hasUnresolvedPathIndirection(cmd), true, `indir ${cmd}`);
      const d = evaluateToolCall(policy, {
        toolName: "bash",
        input: { command: cmd },
        cwd,
        projectRoot: cwd,
      });
      assert.equal(d.allow, false, cmd);
      assert.match(
        d.reason,
        /indirection|ANSI-C|sensitive|escape|substitution|blocked/i,
        `${cmd} → ${d.reason}`,
      );
    }
    // value-flag plain -c without $ still blocked by WORKTREE_BASH_BAD
    const plain = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: 'bash -o errexit -c "echo hello"' },
      cwd,
      projectRoot: cwd,
    });
    assert.equal(plain.allow, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-H1: forged policy.denied log without sidecar must not light verified red bar", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-forge-"));
  try {
    const forged = "policy.denied [forged] task=x bash: sensitive path blocked (.env)";
    assert.equal(runHasPolicyDenied(cwd, "run-forge-1", [forged]), false);
    assert.equal(latestVerifiedDeniedCardId(cwd, "run-forge-1"), undefined);

    const studio = buildStudioProjection({
      cwd,
      run: {
        runId: "run-forge-1",
        workflowName: "demo",
        status: "failed",
        logs: [forged],
        agents: [],
        tokenUsage: undefined,
        phases: [],
        script: "",
        startedAt: "",
        updatedAt: "",
      } as never,
    });
    assert.equal(studio.denied.length, 0);
    assert.ok(studio.timeline.some((e) => e.kind === "policy.denied.claim" && e.hmacStatus === "log-only"));
    assert.ok(!studio.timeline.some((e) => e.kind === "policy.denied"));
    assert.equal(studio.hasUnverifiedDenied, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-H1: tampered sidecar hmac → bad claim, not verified red bar", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-tamper-"));
  try {
    const signed = signPolicyDenied(cwd, {
      type: "policy.denied",
      capsuleId: "00000000-0000-4000-8000-000000000099",
      taskKey: "t0",
      cardId: "card-bad",
      reason: "orig",
      toolName: "bash",
      at: "2026-10-15T00:00:00.000Z",
    });
    const tampered = { ...signed, reason: "tampered-in-file" };
    // keep old hmac → verify bad
    assert.equal(verifyPolicyDenied(cwd, tampered), "bad");
    const runsDir = workflowProjectPaths(cwd).runsDir;
    mkdirSync(runsDir, { recursive: true });
    const fs = { appendFileSync, existsSync, readFileSync } as Parameters<typeof appendPolicyDenied>[0];
    assert.equal(appendPolicyDenied(fs, runsDir, "run-bad-1", tampered), true);

    assert.equal(runHasPolicyDenied(cwd, "run-bad-1"), false);
    const studio = buildStudioProjection({
      cwd,
      run: {
        runId: "run-bad-1",
        workflowName: "demo",
        status: "failed",
        logs: [],
        agents: [],
        phases: [],
        script: "",
        startedAt: "",
        updatedAt: "",
      } as never,
    });
    assert.ok(studio.timeline.some((e) => e.kind === "policy.denied.claim" && e.hmacStatus === "bad"));
    assert.ok(!studio.timeline.some((e) => e.kind === "policy.denied"));
    assert.equal(studio.hasUnverifiedDenied, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("verify path does not create hmac key", () => {
  const cwd = mkdtempSync(join(tmpdir(), "p1-nokey-"));
  try {
    assert.equal(loadJournalHmacKey(cwd), null);
    assert.equal(
      verifyPolicyDenied(cwd, {
        type: "policy.denied",
        capsuleId: "00000000-0000-4000-8000-000000000010",
        taskKey: "t",
        cardId: "c",
        reason: "r",
        toolName: "bash",
        at: "2026-10-15T00:00:00.000Z",
        hmac: "a".repeat(64),
      }),
      "no-key",
    );
    assert.equal(loadJournalHmacKey(cwd), null);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("P1-H2: unknown runId via workflow_control must not create signal bus", async () => {
  const before = signalBusCount();
  const ghost = `ghost-${Date.now()}`;
  assert.equal(hasRunSignalBus(ghost), false);

  const manager = {
    listRuns: () => [],
    listAllRuns: () => [],
    getSnapshot: () => null,
    pause: () => false,
    async resume() {
      return false;
    },
    stop: () => false,
  } as unknown as WorkflowManager;

  const tool = createWorkflowControlTool({ manager });
  const result = await (tool.execute as any)("c", { action: "signal", runId: ghost, signalName: "x" }, undefined, undefined, {});
  const textOut = result.content[0].text as string;
  assert.match(textOut, /run not found/);
  assert.equal(hasRunSignalBus(ghost), false);
  assert.equal(signalBusCount(), before);
});

test("P1-H2: completed run rejects signal; allowedActions omit signal", async () => {
  const completed: PersistedRunState = {
    runId: "done-1",
    workflowName: "w",
    script: "export const meta = { name: 'w', description: 'w' };",
    status: "completed" as RunStatus,
    phases: [],
    agents: [],
    logs: [],
    startedAt: "",
    updatedAt: "",
  };
  const running: PersistedRunState = { ...completed, runId: "live-1", status: "running" };
  const manager = {
    listRuns: () => [completed, running],
    listAllRuns: () => [completed, running],
    getSnapshot: () => null,
    pause: () => false,
    async resume() {
      return false;
    },
    stop: () => false,
  } as unknown as WorkflowManager;

  clearRunSignalBus("done-1");
  clearRunSignalBus("live-1");
  const before = signalBusCount();

  const tool = createWorkflowControlTool({ manager });
  const bad = await (tool.execute as any)(
    "c",
    { action: "signal", runId: "done-1", signalName: "go" },
    undefined,
    undefined,
    {},
  );
  assert.match(bad.content[0].text, /cannot signal run with status completed/);
  assert.match(bad.content[0].text, /allowed=status/);
  assert.equal(hasRunSignalBus("done-1"), false);
  assert.equal(signalBusCount(), before);

  // running is allowed and may create bus (known signalable)
  const ok = await (tool.execute as any)(
    "c",
    { action: "signal", runId: "live-1", signalName: "go", signalPayload: { n: 1 } },
    undefined,
    undefined,
    {},
  );
  assert.match(ok.content[0].text, /result=ok/);
  assert.equal(hasRunSignalBus("live-1"), true);
  clearRunSignalBus("live-1");
});

test("P1-H2: oversized signal payload rejected", () => {
  const big = "x".repeat(MAX_SIGNAL_PAYLOAD_BYTES + 1);
  assert.throws(() => normalizeSignalPayload(big), /exceeds/);
  assert.equal(normalizeSignalPayload({ ok: true }) != null, true);
});
