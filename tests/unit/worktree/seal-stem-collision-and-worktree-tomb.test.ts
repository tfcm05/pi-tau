/**
 * removeSealedWorktree TOCTOU（rename-tomb）。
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
import { removeSealedWorktree, resolveWorktreeSeal } from "../../../src/worktree/worktree-seal.js";

test("rename-tomb 成功删除普通目录候选；兄弟树仍在（稳态，非 mid-flight 注入）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-seal-tomb-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "i");
  const sealLex = join(repo, ".pi", "worktrees");
  mkdirSync(sealLex, { recursive: true });
  const victim = join(sealLex, "victim-tree");
  const attacker = join(sealLex, "attacker-tree");
  mkdirSync(victim, { recursive: true });
  mkdirSync(attacker, { recursive: true });
  writeFileSync(join(victim, "keep.txt"), "SAFE\n");
  writeFileSync(join(attacker, "x.txt"), "attack\n");
  // 普通目录成功走 rename→tomb→rm；证明兄弟不被误删。
  // 真 mid-flight「lstat 后换成 symlink」注入见稳态测（候选已是→兄弟的 symlink）。
  const seal = await resolveWorktreeSeal(realpathSync(repo));
  assert.equal(seal.ok, true);
  const r = await removeSealedWorktree({
    repoRoot: realpathSync(repo),
    path: attacker,
  });
  assert.equal(r.ok, true);
  assert.equal(existsSync(victim), true);
  assert.equal(existsSync(join(victim, "keep.txt")), true);
  rmSync(repo, { recursive: true, force: true });
});

test("词法路径在删除前已是指向兄弟的 symlink → 拒且兄弟仍在", async () => {
  const repo = mkdtempSync(join(tmpdir(), "pi-seal-symlink-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(join(repo, "f.txt"), "x\n");
  git("add", ".");
  git("commit", "-q", "-m", "i");
  const sealLex = join(repo, ".pi", "worktrees");
  mkdirSync(sealLex, { recursive: true });
  const victim = join(sealLex, "victim");
  const attacker = join(sealLex, "attacker");
  mkdirSync(victim, { recursive: true });
  writeFileSync(join(victim, "keep.txt"), "SAFE\n");
  // attacker starts as symlink to victim (steady-state sibling attack)
  symlinkSync(victim, attacker);
  const r = await removeSealedWorktree({
    repoRoot: realpathSync(repo),
    path: attacker,
  });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /symlink/);
  assert.equal(existsSync(join(victim, "keep.txt")), true);
  rmSync(repo, { recursive: true, force: true });
});
