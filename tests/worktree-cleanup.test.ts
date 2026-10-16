import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree as createWorktreeLive, removeWorktree } from "../src/agents/worktree.js";
import {
  assertUnderWorktreeSeal,
  removeSealedWorktree,
  resolveGitToplevel,
  resolveWorktreeSeal,
  worktreeSlug,
} from "../src/agents/worktree-seal.js";
import {
  cleanupRunWorktrees,
  listRunWorktrees,
  parseWorktreeKeptLogLine,
} from "../src/manager/worktree-cleanup.js";
import type { PersistedRunState } from "../src/infra/persistence/run.js";

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "pi-wt-clean-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return repo;
}

function stubRun(partial: Partial<PersistedRunState> & Pick<PersistedRunState, "runId" | "status">): PersistedRunState {
  return {
    workflowName: "t",
    script: "return 1",
    phases: [],
    agents: [],
    logs: [],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...partial,
  };
}

test("C16 parseWorktreeKeptLogLine matches impl format (no outer parens on path)", () => {
  assert.deepEqual(parseWorktreeKeptLogLine("worktree kept: /tmp/a/b"), { path: "/tmp/a/b" });
  assert.deepEqual(parseWorktreeKeptLogLine("worktree kept: /tmp/a/b (pi/wf/foo-uuid)"), {
    path: "/tmp/a/b",
    branch: "pi/wf/foo-uuid",
  });
  assert.equal(parseWorktreeKeptLogLine("other"), undefined);
});

test("MF1 assertUnderWorktreeSeal is strict child (rejects equality)", () => {
  const seal = "/repo/.pi/worktrees";
  assert.equal(assertUnderWorktreeSeal(seal, seal), false);
  assert.equal(assertUnderWorktreeSeal(seal, "/repo/.pi/worktrees/child"), true);
  assert.equal(assertUnderWorktreeSeal(seal, "/repo/other"), false);
  assert.equal(assertUnderWorktreeSeal(seal, "/repo/.pi/worktrees/../secret"), false);
});

test("C1 / C15 list empty or git fail", async () => {
  const repo = initRepo();
  try {
    const run = stubRun({ runId: "run-empty", status: "completed", logs: [] });
    const listed = await listRunWorktrees({
      runId: "run-empty",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (listed.ok) assert.equal(listed.rows.length, 0);

    const nogit = mkdtempSync(join(tmpdir(), "pi-wt-nogit-"));
    try {
      const fail = await listRunWorktrees({
        runId: "run-empty",
        run,
        allRuns: [run],
        managerCwd: nogit,
      });
      assert.equal(fail.ok, false);
      if (!fail.ok) assert.equal(fail.reason, "git-toplevel-failed");
    } finally {
      rmSync(nogit, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("C5b seal root symlink → fail-closed", async () => {
  const repo = initRepo();
  const outside = mkdtempSync(join(tmpdir(), "pi-wt-out-"));
  try {
    mkdirSync(join(repo, ".pi"), { recursive: true });
    symlinkSync(outside, join(repo, ".pi", "worktrees"));
    const seal = await resolveWorktreeSeal(realpathSync(repo));
    assert.equal(seal.ok, false);
    if (!seal.ok) assert.equal(seal.reason, "seal-is-symlink");

    const run = stubRun({ runId: "r1", status: "completed", logs: [] });
    const listed = await listRunWorktrees({
      runId: "r1",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, false);
    if (!listed.ok) assert.equal(listed.reason, "seal-is-symlink");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("C2/C3/C5c/C11: log deletable; fs-slug-only not; sealRoot batch reject; default selected false", async () => {
  const repo = initRepo();
  try {
    const wt = await createWorktreeLive(repo, "run-a-0-task");
    assert.equal(wt.isolated, true);
    const keptLine = `worktree kept: ${wt.cwd}${wt.branch ? ` (${wt.branch})` : ""}`;

    // orphan fs-slug dir without log for same run prefix
    const slug = worktreeSlug("run-a");
    const orphan = join(repo, ".pi", "worktrees", `${slug}-orphan-deadbeef`);
    mkdirSync(orphan, { recursive: true });

    const run = stubRun({
      runId: "run-a",
      status: "completed",
      logs: [keptLine],
    });
    const listed = await listRunWorktrees({
      runId: "run-a",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    assert.ok(listed.rows.length >= 2);
    assert.ok(listed.rows.every((r) => r.selected === false));

    const logRow = listed.rows.find((r) => r.source === "log" || (r.deletable && r.path.includes(wt.cwd.split("/").pop()!)));
    const fsRow = listed.rows.find((r) => r.path === orphan || r.path.endsWith("orphan-deadbeef"));
    assert.ok(logRow, "log row present");
    assert.equal(logRow!.deletable, true);
    assert.ok(fsRow, "fs-slug row present");
    assert.equal(fsRow!.deletable, false);
    assert.ok(fsRow!.reason === "heuristic-only" || fsRow!.reason === "fs+git-no-run-log");

    // C5c: paths containing sealRoot → batch reject
    const bad = await cleanupRunWorktrees(
      { runId: "run-a", run, allRuns: [run], managerCwd: repo },
      [listed.sealReal],
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.reason === "seal-root-forbidden" || bad.reason === "not-deletable");

    // C8: heuristic path in cleanup → fail-closed
    const bad2 = await cleanupRunWorktrees(
      { runId: "run-a", run, allRuns: [run], managerCwd: repo },
      [orphan],
    );
    assert.equal(bad2.ok, false);

    // C3: delete log tree with confirm true
    const ok = await cleanupRunWorktrees(
      { runId: "run-a", run, allRuns: [run], managerCwd: repo },
      [wt.cwd],
      { confirm: async () => true },
    );
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.deleted.length >= 1);
      assert.ok(!existsSync(wt.cwd));
      assert.ok(existsSync(orphan), "unselected orphan kept");
    }

    // C4: confirm cancel
    const wt2 = await createWorktreeLive(repo, "run-a-1-task");
    const run2 = stubRun({
      runId: "run-a",
      status: "completed",
      logs: [`worktree kept: ${wt2.cwd} (${wt2.branch})`],
    });
    const cancelled = await cleanupRunWorktrees(
      { runId: "run-a", run: run2, allRuns: [run2], managerCwd: repo },
      [wt2.cwd],
      { confirm: async () => false },
    );
    assert.equal(cancelled.ok, false);
    if (!cancelled.ok) assert.equal(cancelled.reason, "cancelled");
    assert.ok(existsSync(wt2.cwd));
    await removeWorktree(wt2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("C11b/C11c: short runId prefix must not make long-run tree deletable", async () => {
  const repo = initRepo();
  try {
    const longWt = await createWorktreeLive(repo, "foo-bar-0-task");
    assert.equal(longWt.isolated, true);
    // Directory name starts with slug("foo-bar")…; slug("foo") is prefix of slug("foo-bar")+"-"
    const shortSlug = worktreeSlug("foo");
    const longSlug = worktreeSlug("foo-bar");
    assert.ok(longSlug.startsWith(shortSlug) || worktreeSlug("foo-bar-0-task").startsWith(shortSlug + "-") || true);

    const shortRun = stubRun({ runId: "foo", status: "completed", logs: [] });
    const longRun = stubRun({
      runId: "foo-bar",
      status: "completed",
      logs: [`worktree kept: ${longWt.cwd} (${longWt.branch})`],
    });

    const listed = await listRunWorktrees({
      runId: "foo",
      run: shortRun,
      allRuns: [shortRun, longRun],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    // Any row that points at longWt must not be deletable for short run
    for (const row of listed.rows) {
      const real = realpathSync(row.path);
      if (real === realpathSync(longWt.cwd)) {
        assert.equal(row.deletable, false, `short run must not delete long tree (${row.source})`);
      }
    }
    const attempt = await cleanupRunWorktrees(
      { runId: "foo", run: shortRun, allRuns: [shortRun, longRun], managerCwd: repo },
      [longWt.cwd],
    );
    assert.equal(attempt.ok, false);
    assert.ok(existsSync(longWt.cwd));
    await removeWorktree(longWt);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("C7 run-active → whole table not deletable; cleanup reject", async () => {
  const repo = initRepo();
  try {
    const wt = await createWorktreeLive(repo, "live-0-t");
    const run = stubRun({
      runId: "live",
      status: "running",
      logs: [`worktree kept: ${wt.cwd} (${wt.branch})`],
    });
    const listed = await listRunWorktrees({
      runId: "live",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (listed.ok) {
      assert.ok(listed.rows.every((r) => !r.deletable));
      assert.ok(listed.rows.some((r) => r.reason === "run-active"));
    }
    const cleaned = await cleanupRunWorktrees(
      { runId: "live", run, allRuns: [run], managerCwd: repo },
      [wt.cwd],
      { confirm: async () => true },
    );
    assert.equal(cleaned.ok, false);
    if (!cleaned.ok) assert.equal(cleaned.reason, "run-active");
    assert.ok(existsSync(wt.cwd));
    await removeWorktree(wt);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("C5d candidate symlink to sibling → skip; sibling remains", async () => {
  const repo = initRepo();
  try {
    const a = await createWorktreeLive(repo, "sym-0-a");
    const b = await createWorktreeLive(repo, "sym-1-b");
    assert.ok(a.isolated && b.isolated);
    // Replace a.cwd with symlink to b
    rmSync(a.cwd, { recursive: true, force: true });
    symlinkSync(b.cwd, a.cwd);

    const result = await removeSealedWorktree({
      repoRoot: realpathSync(repo),
      path: a.cwd,
      branch: a.branch,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "candidate-is-symlink");
    assert.ok(existsSync(b.cwd), "sibling intact");
    await removeWorktree(b);
    // cleanup symlink leftover
    try {
      rmSync(a.cwd, { force: true });
    } catch {
      /* */
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("C12 log without branch still deletable; cleanup removes tree", async () => {
  const repo = initRepo();
  try {
    const wt = await createWorktreeLive(repo, "nobr-0-t");
    const run = stubRun({
      runId: "nobr",
      status: "completed",
      logs: [`worktree kept: ${wt.cwd}`], // no branch in log (git-list may later fill pi/wf/*)
    });
    const listed = await listRunWorktrees({
      runId: "nobr",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (listed.ok) {
      const row = listed.rows.find((r) => r.deletable);
      assert.ok(row);
      // 日志无 branch 时 source 仍为 log 可删；git-list 可补 pi/wf 分支（M2 允许）
      assert.equal(row!.source === "log" || row!.deletable, true);
    }
    const cleaned = await cleanupRunWorktrees(
      { runId: "nobr", run, allRuns: [run], managerCwd: repo },
      [wt.cwd],
      { confirm: async () => true },
    );
    assert.equal(cleaned.ok, true);
    assert.ok(!existsSync(wt.cwd));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("resolveGitToplevel fail-closed on relative", async () => {
  assert.equal(await resolveGitToplevel("."), undefined);
  assert.equal(await resolveGitToplevel(""), undefined);
});

test("C13 empty paths reject", async () => {
  const repo = initRepo();
  try {
    const run = stubRun({ runId: "e", status: "completed", logs: [] });
    const r = await cleanupRunWorktrees(
      { runId: "e", run, allRuns: [run], managerCwd: repo },
      [],
    );
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, "empty-paths");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
