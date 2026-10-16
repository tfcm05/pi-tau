import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { listRunWorktrees, type ListRunWorktreesContext } from "../src/manager/worktree-cleanup.js";
import type { PersistedRunState, PersistedWorktreeEntry } from "../src/infra/persistence/run.js";
import { buildPersistedRunState } from "../src/manager/persist.js";
import type { ManagedRun } from "../src/manager/types.js";
import { WorkflowManager } from "../src/manager/index.js";

function gitInit(dir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "README"), "x\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

function baseRun(over: Partial<PersistedRunState> = {}): PersistedRunState {
  return {
    runId: "run-a",
    workflowName: "w",
    script: "export default async () => {}",
    status: "completed",
    phases: [],
    agents: [],
    logs: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

test("P1/P2: persist entries → list source=persist deletable", async () => {
  const repo = mkdtempSync(join(tmpdir(), "dw-pwt-"));
  try {
    gitInit(repo);
    const seal = join(repo, ".pi", "worktrees");
    const leaf = `agent-${randomUUID()}`;
    const wtPath = join(seal, leaf);
    mkdirSync(wtPath, { recursive: true });
    const branch = `pi/wf/${leaf}`;
    execFileSync("git", ["branch", branch], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", wtPath, branch], { cwd: repo });

    const entry: PersistedWorktreeEntry = {
      callId: "run-a:0",
      callIndex: 0,
      path: wtPath,
      branch,
      kept: true,
      at: new Date().toISOString(),
    };
    const run = baseRun({ worktrees: [entry] });
    const ctx: ListRunWorktreesContext = {
      runId: run.runId,
      run,
      allRuns: [run],
      managerCwd: repo,
      persistedWorktrees: run.worktrees,
    };
    const listed = await listRunWorktrees(ctx);
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const row = listed.rows.find((r) => r.source === "persist");
    assert.ok(row);
    assert.equal(row!.deletable, true);
    assert.equal(row!.mergeable, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("P3: old run without worktrees → still lists via log only", async () => {
  const repo = mkdtempSync(join(tmpdir(), "dw-pwt-old-"));
  try {
    gitInit(repo);
    const seal = join(repo, ".pi", "worktrees");
    const leaf = `agent-${randomUUID()}`;
    const wtPath = join(seal, leaf);
    mkdirSync(wtPath, { recursive: true });
    const branch = `pi/wf/${leaf}`;
    execFileSync("git", ["branch", branch], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", wtPath, branch], { cwd: repo });

    const run = baseRun({
      logs: [`worktree kept: ${wtPath} (${branch})`],
    });
    const listed = await listRunWorktrees({
      runId: run.runId,
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    assert.ok(listed.rows.some((r) => r.source === "log" && r.deletable));
    assert.ok(listed.rows.every((r) => r.source !== "persist"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("L2-N2: kept:false does not become deletable via persist", async () => {
  const repo = mkdtempSync(join(tmpdir(), "dw-pwt-kfalse-"));
  try {
    gitInit(repo);
    const seal = join(repo, ".pi", "worktrees");
    const leaf = `agent-${randomUUID()}`;
    const wtPath = join(seal, leaf);
    mkdirSync(wtPath, { recursive: true });
    const run = baseRun({
      worktrees: [
        {
          callId: "run-a:1",
          path: wtPath,
          kept: false,
          at: new Date().toISOString(),
        },
      ],
    });
    const listed = await listRunWorktrees({
      runId: run.runId,
      run,
      allRuns: [run],
      managerCwd: repo,
      persistedWorktrees: run.worktrees,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    assert.ok(listed.rows.every((r) => r.source !== "persist"));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("L2-N1: other active run worktrees[] marks path-occupied", async () => {
  const repo = mkdtempSync(join(tmpdir(), "dw-pwt-occ-"));
  try {
    gitInit(repo);
    const seal = join(repo, ".pi", "worktrees");
    const leaf = `agent-${randomUUID()}`;
    const wtPath = join(seal, leaf);
    mkdirSync(wtPath, { recursive: true });
    const branch = `pi/wf/${leaf}`;
    execFileSync("git", ["branch", branch], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", wtPath, branch], { cwd: repo });

    const self = baseRun({
      runId: "self",
      status: "completed",
      worktrees: [
        {
          callId: "self:0",
          path: wtPath,
          branch,
          kept: true,
          at: new Date().toISOString(),
        },
      ],
    });
    const other = baseRun({
      runId: "other",
      status: "running",
      worktrees: [
        {
          callId: "other:0",
          path: wtPath,
          branch,
          kept: true,
          at: new Date().toISOString(),
        },
      ],
      logs: [],
    });
    const listed = await listRunWorktrees({
      runId: self.runId,
      run: self,
      allRuns: [self, other],
      managerCwd: repo,
      persistedWorktrees: self.worktrees,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const row = listed.rows.find((r) => r.source === "persist");
    assert.ok(row);
    assert.equal(row!.deletable, false);
    assert.equal(row!.reason, "path-occupied");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("buildPersistedRunState projects worktrees when non-empty", () => {
  const managed = {
    runId: "r1",
    status: "completed",
    snapshot: {
      name: "n",
      phases: [],
      logs: [],
      agents: [],
      agentCount: 0,
      runningCount: 0,
      doneCount: 0,
      errorCount: 0,
    },
    controller: new AbortController(),
    startedAt: new Date(),
    script: "s",
    journal: [],
    checkpoint: undefined,
    pendingDelivery: undefined,
    background: true,
    sessionId: undefined,
    parentSessionId: undefined,
    parentSessionFile: undefined,
    autoResume: true,
    resumeMode: undefined,
    checkpointCallSites: undefined,
    worktrees: [
      {
        callId: "r1:0",
        path: "/tmp/x",
        kept: true,
        at: "2026-01-01T00:00:00.000Z",
      },
    ],
    tokenBudget: null,
    costBudget: null,
    toolset: undefined,
    maxAgents: undefined,
    agentTimeoutMs: null,
    concurrency: 1,
    agentRetries: 0,
    agentTimestamps: new Map(),
    agentsById: new Map(),
    agentSessionsByCallId: new Map(),
    replayedAgentStatesByCallId: new Map(),
    agentTimestampsByCallId: new Map(),
    replayedAgentCalls: new Set(),
  } as unknown as ManagedRun;
  const state = buildPersistedRunState(managed);
  assert.equal(state.worktrees?.length, 1);
  assert.equal(state.worktrees![0]!.path, "/tmp/x");
});

test("P4/LS-N1: cleanup success prunes path from persisted worktrees[]", async () => {
  const repo = mkdtempSync(join(tmpdir(), "dw-pwt-prune-"));
  try {
    gitInit(repo);
    const seal = join(repo, ".pi", "worktrees");
    const leaf = `agent-${randomUUID()}`;
    const wtPath = join(seal, leaf);
    mkdirSync(wtPath, { recursive: true });
    const branch = `pi/wf/${leaf}`;
    execFileSync("git", ["branch", branch], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-q", wtPath, branch], { cwd: repo });
    const wtReal = realpathSync(wtPath);

    const runId = "run-prune";
    const entry: PersistedWorktreeEntry = {
      callId: `${runId}:0`,
      callIndex: 0,
      path: wtPath,
      branch,
      kept: true,
      at: new Date().toISOString(),
    };
    const run = baseRun({
      runId,
      status: "completed",
      worktrees: [entry],
      logs: [`worktree kept: ${wtPath} (${branch})`],
    });

    const manager = new WorkflowManager({ cwd: repo, sessionId: "sess-prune" });
    manager.getPersistence().save(run);

    const before = manager.getPersistence().load(runId);
    assert.ok(before?.worktrees?.some((w) => w.path === wtPath || realpathSync(w.path) === wtReal));

    const result = await manager.cleanupRunWorktrees(runId, [wtPath], {
      confirm: async () => true,
    });
    assert.equal(result.ok, true, `cleanup should succeed: ${JSON.stringify(result)}`);
    assert.ok(result.ok && result.deleted.some((d) => d === wtReal || d === wtPath));
    assert.equal(existsSync(wtPath), false, "worktree dir should be gone");

    const after = manager.getPersistence().load(runId);
    assert.ok(after, "run record must remain");
    const remaining = after!.worktrees ?? [];
    assert.equal(
      remaining.some((w) => {
        try {
          return realpathSync(w.path) === wtReal || w.path === wtPath;
        } catch {
          return w.path === wtPath;
        }
      }),
      false,
      "pruned worktrees[] must not contain deleted path",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
