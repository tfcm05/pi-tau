/**
 * 进程崩溃遗留的 worktree active 记录在 Manager 启动对账时释放为 kept。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorktree } from "../../../src/worktree/worktree.js";
import { readWorktreeRecords } from "../../../src/worktree/registry.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "wt-manager-orphan-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return repo;
}

test("WorkflowManager 启动对账释放无租约的 active worktree 记录（含嵌套 runId）", async () => {
  const repo = makeRepo();
  try {
    const orphan = await createWorktree(repo, "orphan", { owner: { runId: "run-root-1-nested2" } });
    assert.equal(orphan.isolated, true);
    assert.equal((await readWorktreeRecords(repo)).find((r) => r.id === orphan.id)?.state, "active");

    new WorkflowManager({ cwd: repo });

    const records = await readWorktreeRecords(repo);
    assert.equal(records.find((r) => r.id === orphan.id)?.state, "kept", "无租约运行留下的 active 记录应变 kept");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
