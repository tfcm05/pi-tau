/**
 * worktree 盘点与清理：归属靠登记册 + Git 注册，可删/可并判定、确认后复核、
 * 删除与合并的安全边界。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree, keepWorktree, removeWorktree } from "../../../src/worktree/worktree.js";
import { listWorktrees, mergeWorktrees, pruneWorktrees } from "../../../src/worktree/inventory.js";
import { assertUnderWorktreeSeal, resolveGitToplevel, resolveWorktreeSeal } from "../../../src/worktree/worktree-seal.js";
import { readWorktreeRecords } from "../../../src/worktree/registry.js";

const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

function git(repo: string, ...args: string[]): string {
  return execFileSync(realGit, ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "wt-inv-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "base\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  return repo;
}

async function keptWorktree(repo: string, name: string, ownerRunId = "run-1") {
  const wt = await createWorktree(repo, name, { owner: { runId: ownerRunId, callId: `${ownerRunId}:0`, label: name } });
  assert.equal(wt.isolated, true);
  await keepWorktree(wt);
  return wt;
}

test("seal 缺失 → 空盘点；seal 是符号链接 → fail-closed", async () => {
  const repo = makeRepo();
  try {
    const empty = await listWorktrees(repo);
    assert.deepEqual(empty, { ok: true, rows: [], repoRoot: repo, sealReal: join(repo, ".pi", "worktrees") });

    const elsewhere = mkdtempSync(join(tmpdir(), "wt-symlink-"));
    try {
      mkdirSync(join(repo, ".pi"), { recursive: true });
      symlinkSync(elsewhere, join(repo, ".pi", "worktrees"));
      const listed = await listWorktrees(repo);
      assert.equal(listed.ok, false);
      assert.equal(listed.ok === false && listed.reason, "seal-is-symlink");
      const seal = await resolveWorktreeSeal(repo);
      assert.equal(seal.ok, false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("kept + Git 注册一致 → 可删可并；active 不可删；无登记只展示", async () => {
  const repo = makeRepo();
  try {
    const active = await createWorktree(repo, "run-active", { owner: { runId: "run-a" } });
    const kept = await keptWorktree(repo, "run-kept", "run-k");
    // 手工建一棵 Git 工作树但不写登记册
    const manual = join(repo, ".pi", "worktrees", "manual-tree");
    git(repo, "worktree", "add", "-b", "pi/wf/manual", manual, "HEAD");

    const listed = await listWorktrees(repo);
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const byId = new Map(listed.rows.map((r) => [r.id, r]));
    assert.equal(byId.get(active.id!)?.state, "active");
    assert.equal(byId.get(active.id!)?.deletable, false);
    assert.equal(byId.get(active.id!)?.reason, "call-active");
    assert.equal(byId.get(active.id!)?.mergeable, false);

    assert.equal(byId.get(kept.id!)?.state, "kept");
    assert.equal(byId.get(kept.id!)?.deletable, true);
    assert.equal(byId.get(kept.id!)?.mergeable, true);
    assert.deepEqual(byId.get(kept.id!)?.owner, { runId: "run-k", callId: "run-k:0", label: "run-kept" });

    assert.equal(byId.get("manual-tree")?.recorded, false);
    assert.equal(byId.get("manual-tree")?.deletable, false);
    assert.equal(byId.get("manual-tree")?.reason, "no-record");
    assert.equal(byId.get("manual-tree")?.mergeable, false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("记录路径缺失 / 不在密封根 / Git 注册丢失 → 不可删", async () => {
  const repo = makeRepo();
  try {
    const missing = await keptWorktree(repo, "run-missing");
    rmSync(missing.cwd, { recursive: true, force: true });
    git(repo, "worktree", "prune");

    const deregistered = await keptWorktree(repo, "run-dereg");
    rmSync(deregistered.cwd, { recursive: true, force: true });
    git(repo, "worktree", "prune");
    mkdirSync(deregistered.cwd, { recursive: true });

    // 记录路径被写到密封根外（模拟脏登记册）：即使目录存在、Git 也注册过，也不可删。
    const outsideDir = mkdtempSync(join(tmpdir(), "wt-outside-"));
    try {
      const outsideId = "outside-record";
      writeFileSync(
        join(repo, ".pi", "worktrees", `${outsideId}.json`),
        JSON.stringify({
          id: outsideId,
          path: outsideDir,
          repoRoot: repo,
          state: "kept",
          createdAt: "2024-01-01T00:00:00.000Z",
        }),
      );

      const listed = await listWorktrees(repo);
      assert.equal(listed.ok, true);
      if (!listed.ok) return;
      const byId = new Map(listed.rows.map((r) => [r.id, r]));
      assert.equal(byId.get(missing.id!)?.deletable, false);
      assert.equal(byId.get(missing.id!)?.reason, "path-missing");
      assert.equal(byId.get(deregistered.id!)?.deletable, false);
      assert.equal(byId.get(deregistered.id!)?.reason, "git-registration-unverified");
      assert.equal(byId.get(outsideId)?.deletable, false);
      assert.equal(byId.get(outsideId)?.reason, "outside-seal");
      const pruned = await pruneWorktrees(repo, [outsideId], { confirm: async () => true });
      assert.equal(pruned.ok === false && pruned.reason, "not-deletable");
      assert.equal(existsSync(outsideDir), true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("assertUnderWorktreeSeal 是严格子路径；resolveGitToplevel 拒绝相对/空路径", async () => {
  assert.equal(assertUnderWorktreeSeal("/repo/.pi/worktrees", "/repo/.pi/worktrees"), false);
  assert.equal(assertUnderWorktreeSeal("/repo/.pi/worktrees", "/repo/.pi/worktrees/child"), true);
  assert.equal(assertUnderWorktreeSeal("/repo/.pi/worktrees", "/repo/other"), false);
  assert.equal(await resolveGitToplevel("."), undefined);
  assert.equal(await resolveGitToplevel(""), undefined);
});

test("prune：空选 / 缺确认 / 取消 / 不可删 id 全部拒绝且不动树", async () => {
  const repo = makeRepo();
  try {
    const kept = await keptWorktree(repo, "run-prune-guard");
    const active = await createWorktree(repo, "run-active-guard");

    assert.deepEqual(await pruneWorktrees(repo, []), { ok: false, reason: "empty-selection", deleted: [], failed: [] });
    assert.equal((await pruneWorktrees(repo, [kept.id!])).ok, false);
    assert.equal(((await pruneWorktrees(repo, [kept.id!])) as { reason: string }).reason, "confirmation-required");
    assert.equal((await pruneWorktrees(repo, [kept.id!], { confirm: async () => false })).ok, false);
    const cancelled = await pruneWorktrees(repo, [kept.id!], { confirm: async () => false });
    assert.equal(cancelled.ok === false && cancelled.reason, "cancelled");
    const notDeletable = await pruneWorktrees(repo, [active.id!], { confirm: async () => true });
    assert.equal(notDeletable.ok === false && notDeletable.reason, "not-deletable");
    const mixed = await pruneWorktrees(repo, [kept.id!, active.id!], { confirm: async () => true });
    assert.equal(mixed.ok === false && mixed.reason, "not-deletable");

    assert.equal(existsSync(kept.cwd), true);
    assert.equal(existsSync(active.cwd), true);
    assert.equal((await readWorktreeRecords(repo)).length, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("prune 成功：删树删分支删记录；确认后被换实例 → 整批拒绝", async () => {
  const repo = makeRepo();
  try {
    const kept = await keptWorktree(repo, "run-prune-ok");
    const confirmations: string[] = [];
    const result = await pruneWorktrees(repo, [kept.id!], {
      confirm: async (message) => {
        confirmations.push(message);
        return true;
      },
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.deleted.length, 1);
    assert.match(confirmations[0]!, /将删除 1 棵 worktree/);
    assert.equal(existsSync(kept.cwd), false);
    assert.equal(git(repo, "branch", "--list", kept.branch!).trim(), "");
    assert.deepEqual(await readWorktreeRecords(repo), []);

    // 确认瞬间被换成另一棵目录（Git 注册已失效）→ 拒绝
    const swapped = await keptWorktree(repo, "run-prune-swap");
    const refused = await pruneWorktrees(repo, [swapped.id!], {
      confirm: async () => {
        rmSync(swapped.cwd, { recursive: true, force: true });
        git(repo, "worktree", "prune");
        mkdirSync(swapped.cwd, { recursive: true });
        writeFileSync(join(swapped.cwd, "fresh.txt"), "new instance\n");
        return true;
      },
    });
    assert.equal(refused.ok === false && refused.reason, "worktree-changed-after-confirm");
    assert.equal(existsSync(join(swapped.cwd, "fresh.txt")), true, "换过实例的目录不能被删");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("merge：无确认 / 取消 / 非可并 / 分离 HEAD / 脏主仓 全部拒绝", async () => {
  const repo = makeRepo();
  try {
    const kept = await keptWorktree(repo, "run-merge-guard");
    writeFileSync(join(kept.cwd, "new.txt"), "from worktree\n");
    git(kept.cwd, "add", ".");
    git(kept.cwd, "commit", "-qm", "worktree change");

    const noConfirm = await mergeWorktrees(repo, [kept.id!]);
    assert.equal(noConfirm.ok === false && noConfirm.reason, "confirmation-required");
    const cancelled = await mergeWorktrees(repo, [kept.id!], { confirm: async () => false });
    assert.equal(cancelled.ok === false && cancelled.reason, "cancelled");
    assert.equal((await mergeWorktrees(repo, [], { confirm: async () => true })).ok, false);

    const active = await createWorktree(repo, "run-merge-active");
    const activeMerge = await mergeWorktrees(repo, [active.id!], { confirm: async () => true });
    assert.equal(activeMerge.ok === false && activeMerge.reason, "not-mergeable");

    // 脏主仓
    writeFileSync(join(repo, "f.txt"), "dirty\n");
    const dirty = await mergeWorktrees(repo, [kept.id!], { confirm: async () => true });
    assert.equal(dirty.ok === false && dirty.reason, "dirty-worktree");
    git(repo, "checkout", "--", "f.txt");

    // 分离 HEAD
    git(repo, "checkout", "-q", "--detach", "HEAD");
    const detached = await mergeWorktrees(repo, [kept.id!], { confirm: async () => true });
    assert.equal(detached.ok === false && detached.reason, "detached-head");
    git(repo, "checkout", "-q", "main");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("merge 成功按盘点序合并，不清树；随后 prune 可删；冲突则 abort 且主仓干净", async () => {
  const repo = makeRepo();
  try {
    const first = await keptWorktree(repo, "aaa-first");
    const second = await keptWorktree(repo, "bbb-second");
    for (const [wt, file] of [[first, "one.txt"], [second, "two.txt"]] as const) {
      writeFileSync(join(wt.cwd, file), `${file}\n`);
      git(wt.cwd, "add", ".");
      git(wt.cwd, "commit", "-qm", file);
    }

    // 传 ids 的顺序与盘点顺序相反：结果仍按盘点路径序
    const merged = await mergeWorktrees(repo, [second.id!, first.id!], { confirm: async () => true });
    assert.equal(merged.ok, true);
    if (merged.ok) {
      assert.deepEqual(merged.merged.map((m) => m.id), [first.id, second.id]);
    }
    assert.equal(readFileSync(join(repo, "one.txt"), "utf8"), "one.txt\n");
    assert.equal(readFileSync(join(repo, "two.txt"), "utf8"), "two.txt\n");
    assert.equal(existsSync(first.cwd), true, "合并不会自动清理工作树");
    assert.equal((await readWorktreeRecords(repo)).length, 2);

    const pruned = await pruneWorktrees(repo, [first.id!, second.id!], { confirm: async () => true });
    assert.equal(pruned.ok, true);
    assert.equal((await readWorktreeRecords(repo)).length, 0);

    // 冲突：两边改同一行
    const conflict = await keptWorktree(repo, "ccc-conflict");
    writeFileSync(join(conflict.cwd, "f.txt"), "worktree-side\n");
    git(conflict.cwd, "add", ".");
    git(conflict.cwd, "commit", "-qm", "conflict side");
    writeFileSync(join(repo, "f.txt"), "main-side\n");
    git(repo, "add", "f.txt");
    git(repo, "commit", "-qm", "main side");
    const conflicted = await mergeWorktrees(repo, [conflict.id!], { confirm: async () => true });
    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.ok === false && conflicted.reason, "conflict");
    assert.equal(git(repo, "status", "--porcelain", "-uno").trim(), "", "冲突已 abort，主仓干净");
    assert.equal(existsSync(conflict.cwd), true, "冲突不删工作树");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree 被手工删掉后 removeWorktree 不留记录（后续盘点不出现幽灵行）", async () => {
  const repo = makeRepo();
  try {
    const wt = await createWorktree(repo, "run-ghost");
    rmSync(wt.cwd, { recursive: true, force: true });
    await removeWorktree(wt);
    const listed = await listWorktrees(repo);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.ok && listed.rows, []);
    assert.deepEqual(await readWorktreeRecords(repo), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
