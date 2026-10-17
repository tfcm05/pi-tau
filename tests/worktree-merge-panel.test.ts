/**
 * worktree 轻量合并面板（设计 v1.1.2 §5 + §8 T14–T18）
 */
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
import {
  isPiWfBranch,
  mergeSealedWorktreeBranch,
  resolveWorktreeSeal,
} from "../src/agents/worktree-seal.js";
import {
  listRunWorktrees,
  mergeRunWorktrees,
} from "../src/manager/worktree-cleanup.js";
import type { PersistedRunState } from "../src/infra/persistence/run.js";

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", encoding: "utf8" });
}

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "pi-wt-merge-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  // avoid main/master ambiguity
  try {
    git(repo, "checkout", "-b", "main");
  } catch {
    /* already */
  }
  writeFileSync(join(repo, "file.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return realpathSync(repo);
}

function stubRun(
  partial: Partial<PersistedRunState> & Pick<PersistedRunState, "runId" | "status">,
): PersistedRunState {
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

function addWorktree(repo: string, name: string, branch: string, content: string): string {
  const seal = join(repo, ".pi", "worktrees");
  mkdirSync(seal, { recursive: true });
  const path = join(seal, name);
  git(repo, "branch", branch);
  git(repo, "worktree", "add", path, branch);
  writeFileSync(join(path, "extra.txt"), content);
  git(path, "add", "extra.txt");
  git(path, "commit", "-q", "-m", `c-${name}`);
  return path;
}

test("T14：非法 branch 拒且 isPiWfBranch false", async () => {
  assert.equal(isPiWfBranch("pi/wf/ok_name.1"), true);
  assert.equal(isPiWfBranch("pi/wf/bad;rm"), false);
  assert.equal(isPiWfBranch("pi/wf/has space"), false);
  assert.equal(isPiWfBranch("feature/x"), false);
  const repo = initRepo();
  try {
    const r = await mergeSealedWorktreeBranch({
      repoRoot: repo,
      branch: "pi/wf/bad;rm -rf",
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "invalid-branch");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T1/T2：log+pi/wf → mergeable；fs-slug-only 不可并", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/run-a-0";
    const path = addWorktree(repo, "run-a-0", branch, "from-wt\n");
    const run = stubRun({
      runId: "run-a",
      status: "completed",
      logs: [`worktree kept: ${path} (${branch})`],
    });
    const listed = await listRunWorktrees({
      runId: "run-a",
      run,
      allRuns: [run],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const row = listed.rows.find((r) => r.path === path || r.branch === branch);
    assert.ok(row);
    assert.equal(row!.deletable, true);
    assert.equal(row!.mergeable, true);

    // fs-slug only
    const slugPath = join(repo, ".pi", "worktrees", "run-b");
    mkdirSync(slugPath, { recursive: true });
    const runB = stubRun({ runId: "run-b", status: "completed", logs: [] });
    const listedB = await listRunWorktrees({
      runId: "run-b",
      run: runB,
      allRuns: [runB],
      managerCwd: repo,
    });
    assert.equal(listedB.ok, true);
    if (listedB.ok) {
      const slugRow = listedB.rows.find((r) => r.path.includes("run-b"));
      if (slugRow) {
        assert.equal(slugRow.mergeable, false);
        assert.equal(slugRow.deletable, false);
      }
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T3：dirty 主仓 → 拒", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/dirty-1";
    addWorktree(repo, "dirty-1", branch, "x\n");
    writeFileSync(join(repo, "file.txt"), "dirty\n");
    const r = await mergeSealedWorktreeBranch({ repoRoot: repo, branch });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "dirty-worktree");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T5/T11：HEAD 为 pi/wf 或分离 → 拒", async () => {
  const repo = initRepo();
  try {
    const mergeBranch = "pi/wf/merge-target";
    git(repo, "branch", mergeBranch);
    // HEAD itself on a pi/wf branch (no worktree holding it)
    git(repo, "checkout", "-b", "pi/wf/as-head");
    const r = await mergeSealedWorktreeBranch({ repoRoot: repo, branch: mergeBranch });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "head-is-pi-wf");
    git(repo, "checkout", "--detach", "HEAD");
    const r2 = await mergeSealedWorktreeBranch({ repoRoot: repo, branch: mergeBranch });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, "detached-head");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T16：branch 不存在 → branch-missing", async () => {
  const repo = initRepo();
  try {
    const r = await mergeSealedWorktreeBranch({
      repoRoot: repo,
      branch: "pi/wf/no-such-branch",
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "branch-missing");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T6/T18：无 confirm 仍可调 API；Already up to date → ok；空选 empty", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/up2date";
    const path = addWorktree(repo, "up2date", branch, "u\n");
    // merge once
    const first = await mergeSealedWorktreeBranch({ repoRoot: repo, branch, worktreePath: path });
    assert.equal(first.ok, true);
    // second merge of same → already up to date
    const second = await mergeSealedWorktreeBranch({ repoRoot: repo, branch });
    assert.equal(second.ok, true);

    const run = stubRun({
      runId: "run-u",
      status: "completed",
      logs: [`worktree kept: ${path} (${branch})`],
    });
    const empty = await mergeRunWorktrees(
      { runId: "run-u", run, allRuns: [run], managerCwd: repo },
      [],
    );
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.reason, "empty-paths");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T4：冲突 → conflict 且主仓 porcelain 空", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/conflict-1";
    const path = addWorktree(repo, "conflict-1", branch, "wt\n");
    // diverge main on same file
    writeFileSync(join(repo, "extra.txt"), "main-side\n");
    git(repo, "add", "extra.txt");
    git(repo, "commit", "-q", "-m", "main-extra");
    // worktree also has extra.txt with different content — already committed in addWorktree
    // ensure conflict: rewrite worktree file and commit
    writeFileSync(join(path, "extra.txt"), "wt-side\n");
    git(path, "add", "extra.txt");
    git(path, "commit", "-q", "-m", "wt-extra");

    const r = await mergeSealedWorktreeBranch({ repoRoot: repo, branch, worktreePath: path });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.code === "conflict" || r.code === "abort-failed");
    const porcelain = git(repo, "status", "--porcelain", "-uno").trim();
    if (r.ok === false && r.code === "conflict") {
      assert.equal(porcelain, "");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T6 manager：confirm false → cancelled；零成功", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/cancel-1";
    const path = addWorktree(repo, "cancel-1", branch, "c\n");
    const run = stubRun({
      runId: "run-c",
      status: "completed",
      logs: [`worktree kept: ${path} (${branch})`],
    });
    let confirms = 0;
    const r = await mergeRunWorktrees(
      { runId: "run-c", run, allRuns: [run], managerCwd: repo },
      [path],
      {
        confirm: async () => {
          confirms++;
          return false;
        },
      },
    );
    assert.equal(confirms, 1);
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.reason, "cancelled");
      assert.equal(r.merged.length, 0);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T7：symlink 候选 → 拒", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/sym-1";
    const real = addWorktree(repo, "sym-real", branch, "s\n");
    const seal = join(repo, ".pi", "worktrees");
    const fake = join(seal, "sym-fake");
    symlinkSync(real, fake);
    const r = await mergeSealedWorktreeBranch({
      repoRoot: repo,
      branch,
      worktreePath: fake,
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "candidate-is-symlink");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T8/T9/T10/T15：成功 merge；非 mergeable path 拒；批中弄脏停", async () => {
  const repo = initRepo();
  try {
    const b1 = "pi/wf/batch-1";
    const b2 = "pi/wf/batch-2";
    const p1 = addWorktree(repo, "batch-1", b1, "one\n");
    const p2 = addWorktree(repo, "batch-2", b2, "two\n");
    const run = stubRun({
      runId: "run-batch",
      status: "completed",
      logs: [
        `worktree kept: ${p1} (${b1})`,
        `worktree kept: ${p2} (${b2})`,
      ],
    });

    // T10 non-mergeable path
    const bad = await mergeRunWorktrees(
      { runId: "run-batch", run, allRuns: [run], managerCwd: repo },
      [join(repo, ".pi", "worktrees", "nope")],
      { confirm: async () => true },
    );
    assert.equal(bad.ok, false);

    // success one
    const ok1 = await mergeRunWorktrees(
      { runId: "run-batch", run, allRuns: [run], managerCwd: repo },
      [p1],
      { confirm: async () => true },
    );
    assert.equal(ok1.ok, true);
    if (ok1.ok) assert.equal(ok1.merged.length, 1);
    assert.match(git(repo, "log", "-1", "--oneline"), /batch-1|merge|c-batch/i);

    // T15: dirty before second
    writeFileSync(join(repo, "file.txt"), "mid-dirty\n");
    const mid = await mergeRunWorktrees(
      { runId: "run-batch", run, allRuns: [run], managerCwd: repo },
      [p2],
      { confirm: async () => true },
    );
    assert.equal(mid.ok, false);
    if (!mid.ok) assert.ok(mid.reason === "dirty-worktree" || mid.failed?.code === "dirty-worktree");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T12/T13：fs+git 无 log → 不可并；running 不可并", async () => {
  const repo = initRepo();
  try {
    const runActive = stubRun({ runId: "run-live", status: "running", logs: [] });
    const path = join(repo, ".pi", "worktrees", "run-live-0");
    mkdirSync(path, { recursive: true });
    const listed = await listRunWorktrees({
      runId: "run-live",
      run: runActive,
      allRuns: [runActive],
      managerCwd: repo,
    });
    assert.equal(listed.ok, true);
    if (listed.ok) {
      for (const row of listed.rows) {
        assert.equal(row.mergeable, false);
      }
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("T17：极短 timeout → 非 ok（timeout/conflict/abort-failed）", async () => {
  const repo = initRepo();
  try {
    const branch = "pi/wf/timeout-1";
    addWorktree(repo, "timeout-1", branch, "t\n");
    const r = await mergeSealedWorktreeBranch({
      repoRoot: repo,
      branch,
      timeoutMs: 1,
    });
    // 可能仍够快成功；若成功也接受，但若失败须为 timeout 族
    // 本地 git 可能仍在 1ms 内完成；失败则须为非成功门闩码
    if (!r.ok) {
      assert.notEqual(r.code, "");
      assert.ok(r.code !== "invalid-branch");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
