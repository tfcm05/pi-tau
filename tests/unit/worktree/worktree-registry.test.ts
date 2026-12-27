/**
 * worktree 登记册：建树写 active 记录、留树标 kept、删树去记录；坏记录跳过。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree, keepWorktree, removeWorktree } from "../../../src/worktree/worktree.js";
import { reconcileAbandonedWorktreesSync } from "../../../src/worktree/reconcile.js";
import {
  forgetWorktreeRecord,
  isWorktreeId,
  markWorktreeRecord,
  readWorktreeRecords,
  worktreeRecordPath,
  worktreeRecordsDir,
} from "../../../src/worktree/registry.js";

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "wt-reg-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return repo;
}

test("createWorktree 写 active 记录并在 keep/remove 时改状态或删除", async () => {
  const repo = makeRepo();
  try {
    const wt = await createWorktree(repo, "run-1-0-edit", {
      owner: { runId: "run-1", callId: "run-1:0", callIndex: 0, label: "edit" },
    });
    assert.equal(wt.isolated, true);
    assert.ok(wt.id);

    const records = await readWorktreeRecords(repo);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.id, wt.id);
    assert.equal(records[0]!.state, "active");
    assert.equal(records[0]!.path, wt.cwd);
    assert.equal(records[0]!.branch, wt.branch);
    assert.deepEqual(records[0]!.owner, { runId: "run-1", callId: "run-1:0", callIndex: 0, label: "edit" });
    assert.ok(existsSync(worktreeRecordPath(repo, wt.id!)));

    await keepWorktree(wt);
    assert.equal((await readWorktreeRecords(repo))[0]!.state, "kept");

    await removeWorktree(wt);
    assert.deepEqual(await readWorktreeRecords(repo), []);
    assert.equal(existsSync(worktreeRecordPath(repo, wt.id!)), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("removeWorktree 删不掉（被锁定）时记录留在 kept，之后仍可盘点", async () => {
  const repo = makeRepo();
  try {
    const wt = await createWorktree(repo, "run-lock");
    execFileSync("git", ["-C", repo, "worktree", "lock", "--reason", "t", wt.cwd], { stdio: "pipe" });
    await removeWorktree(wt);
    const records = await readWorktreeRecords(repo);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.state, "kept");

    execFileSync("git", ["-C", repo, "worktree", "unlock", wt.cwd], { stdio: "pipe" });
    await removeWorktree(wt);
    assert.deepEqual(await readWorktreeRecords(repo), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("坏记录 / 不合形状的记录被跳过，不影响其余条目", async () => {
  const repo = makeRepo();
  try {
    const dir = worktreeRecordsDir(repo);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "broken.json"), "{not json", "utf8");
    writeFileSync(join(dir, "wrong-id.json"), JSON.stringify({ id: "other", path: "/x", repoRoot: repo, state: "kept", createdAt: "t" }));
    writeFileSync(join(dir, "bad-state.json"), JSON.stringify({ id: "bad-state", path: "/x", repoRoot: repo, state: "gone", createdAt: "t" }));
    writeFileSync(join(dir, "no-path.json"), JSON.stringify({ id: "no-path", repoRoot: repo, state: "kept", createdAt: "t" }));
    writeFileSync(join(dir, "ok.json"), JSON.stringify({ id: "ok", path: "/x", repoRoot: repo, state: "kept", createdAt: "2024-01-01T00:00:00.000Z" }));
    writeFileSync(join(dir, "evil.json.txt"), "{}", "utf8");
    writeFileSync(join(dir, "bad..name.json"), "{}", "utf8");

    const records = await readWorktreeRecords(repo);
    assert.deepEqual(records.map((r) => r.id), ["ok"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("isWorktreeId 拒绝路径穿越与空 id；mark/forget 对未知 id 无害", async () => {
  assert.equal(isWorktreeId("run-1-abcd"), true);
  assert.equal(isWorktreeId("../escape"), false);
  assert.equal(isWorktreeId("a/b"), false);
  assert.equal(isWorktreeId(".hidden"), false);
  assert.equal(isWorktreeId(""), false);
  assert.equal(isWorktreeId("a..b"), false);

  const repo = mkdtempSync(join(tmpdir(), "wt-reg-empty-"));
  try {
    assert.equal(await markWorktreeRecord(repo, "missing", "kept"), false);
    await forgetWorktreeRecord(repo, "missing");
    assert.equal(await markWorktreeRecord(repo, "../escape", "kept"), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("启动对账把无主 active 记录标回 kept，不碰仍有主的树", async () => {
  const repo = makeRepo();
  try {
    const stale = await createWorktree(repo, "stale", { owner: { runId: "run-old" } });
    const live = await createWorktree(repo, "live", { owner: { runId: "run-live" } });
    const changed = reconcileAbandonedWorktreesSync(repo, (owner) => owner?.runId === "run-old");
    assert.equal(changed, 1);
    const records = await readWorktreeRecords(repo);
    assert.equal(records.find((r) => r.id === stale.id)?.state, "kept");
    assert.equal(records.find((r) => r.id === live.id)?.state, "active");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
