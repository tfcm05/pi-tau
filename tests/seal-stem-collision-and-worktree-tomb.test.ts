/**
 * 密封卡 stem 碰撞 + removeSealedWorktree TOCTOU（rename-tomb）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeSealedWorktree, resolveWorktreeSeal } from "../src/agents/worktree-seal.js";
import {
  safePolicyFileStem,
  sealedPolicyPath,
  writeSealedPolicy,
} from "../src/sealed-tool-policy/seal.js";
import {
  openSealedPolicyFile,
  resolveSealedPolicyTaskKey,
} from "../src/ui/navigator/file-pager.js";
import { workflowProjectPaths } from "../src/infra/persistence/paths.js";

function policy(taskKey: string, cardId: string) {
  return {
    taskKey,
    cardId,
    tools: { allow: [] as string[], deny: [] as string[] },
  } as never;
}

test("同 stem 不同 taskKey → 第二写 throw，盘上仍为第一张卡", () => {
  const runsDir = mkdtempSync(join(tmpdir(), "pi-seal-stem-"));
  try {
    const a = "Foo Bar";
    const b = "Foo-Bar";
    assert.equal(safePolicyFileStem(a), safePolicyFileStem(b));
    const p1 = writeSealedPolicy({
      runsDir,
      runId: "run1",
      capsuleId: "cap",
      policy: policy(a, "c1"),
    });
    assert.equal(p1, sealedPolicyPath(runsDir, "run1", a));
    assert.throws(
      () =>
        writeSealedPolicy({
          runsDir,
          runId: "run1",
          capsuleId: "cap",
          policy: policy(b, "c2"),
        }),
      /stem collision|refusing/,
    );
    const raw = JSON.parse(readFileSync(p1, "utf8"));
    assert.equal(raw.taskKey, a);
    assert.equal(raw.cardId, "c1");
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("同 taskKey 重写允许", () => {
  const runsDir = mkdtempSync(join(tmpdir(), "pi-seal-rewrite-"));
  try {
    writeSealedPolicy({
      runsDir,
      runId: "run1",
      capsuleId: "cap",
      policy: policy("same-key", "c1"),
    });
    const p2 = writeSealedPolicy({
      runsDir,
      runId: "run1",
      capsuleId: "cap",
      policy: policy("same-key", "c1-updated"),
    });
    const raw = JSON.parse(readFileSync(p2, "utf8"));
    assert.equal(raw.cardId, "c1-updated");
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});

test("S6：resolveSealedPolicyTaskKey 不用裸 label", () => {
  assert.equal(
    resolveSealedPolicyTaskKey({
      timelineCursor: 0,
      timeline: [{ kind: "agent", label: "implement-step" }],
    }),
    undefined,
  );
  assert.equal(
    resolveSealedPolicyTaskKey({
      timelineCursor: 0,
      timeline: [{ kind: "agent", taskKeyCost: "implement-step", label: "x" }],
    }),
    "implement-step",
  );
});

test("S5：runDir 外链 → openSealedPolicy 拒", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-s5-"));
  const outside = mkdtempSync(join(tmpdir(), "pi-s5-out-"));
  const runsDir = workflowProjectPaths(cwd).runsDir;
  try {
    mkdirSync(runsDir, { recursive: true });
    const runId = "run-s5";
    // plant policies outside and symlink runDir
    const outsidePol = join(outside, "policies");
    mkdirSync(outsidePol, { recursive: true });
    writeFileSync(
      join(outsidePol, `${safePolicyFileStem("t")}.json`),
      JSON.stringify({
        v: 1,
        capsuleId: "c",
        taskKey: "t",
        cardId: "c1",
        policySha256: "x",
        policy: { taskKey: "t", cardId: "c1" },
        sealedAt: "2026-01-01T00:00:00Z",
      }) + "\n",
    );
    symlinkSync(outside, join(runsDir, runId));
    const opened = await openSealedPolicyFile({ cwd, runId, taskKey: "t" });
    assert.equal(opened.ok, false);
    if (!opened.ok) assert.match(opened.reason, /越界/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(workflowProjectPaths(cwd).rootDir, { recursive: true, force: true });
  }
});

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

test("X1：taskKey 含 / 可打开（stem 定位 + 卡内 taskKey 校验）", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-x1-"));
  const runsDir = workflowProjectPaths(cwd).runsDir;
  try {
    mkdirSync(runsDir, { recursive: true });
    const runId = "run-x1";
    const taskKey = "a/b";
    writeSealedPolicy({
      runsDir,
      runId,
      capsuleId: "cap",
      policy: policy(taskKey, "cx"),
    });
    const opened = await openSealedPolicyFile({ cwd, runId, taskKey });
    assert.equal(opened.ok, true);
    if (opened.ok) {
      assert.ok(opened.lines.some((l) => l.includes("a/b") || l.includes('"taskKey"')));
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(workflowProjectPaths(cwd).rootDir, { recursive: true, force: true });
  }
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
