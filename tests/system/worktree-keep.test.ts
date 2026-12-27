/**
 * `isolation: "worktree"` 的两种收尾（留树 / 删树）落到 worktree 模块自己的登记册上，
 * 以及模块的两条面：`worktree` 工具与 `/worktree` 斜杠命令。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerWorktreeCommands } from "../../src/worktree/slash.js";
import { createWorktreeTool } from "../../src/worktree/tool.js";
import { listWorktrees } from "../../src/worktree/inventory.js";
import { readWorktreeRecords } from "../../src/worktree/registry.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "../helpers/mock-pi.js";
import { WorkflowManager } from "../../src/workflow/manager/manager.js";
import { withIsolatedHome } from "../helpers/fake-home.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function makeRepo(): string {
  const cwd = mkdtempSync(join(tmpdir(), "wt-repo-"));
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "t");
  writeFileSync(join(cwd, "a.txt"), "a\n", "utf8");
  git(cwd, "add", "a.txt");
  git(cwd, "commit", "-qm", "init");
  return cwd;
}

const script = (keep: boolean) =>
  [
    "export const meta = { name: 'wt', description: 'd' }",
    `const a = await agent('do it', { label: 'A', isolation: 'worktree', keepWorktree: ${keep} })`,
    "return { a }",
  ].join("\n");

async function runIsolated(repo: string, keep: boolean) {
  const seen: Array<string | undefined> = [];
  const manager = new WorkflowManager({
    cwd: repo,
    agent: {
      async run(_prompt: string, options?: { cwd?: string }) {
        seen.push(options?.cwd);
        return "done";
      },
    },
  } as never);
  const { runId, promise } = manager.startInBackground(script(keep));
  await promise;
  return { manager, runId, worktree: seen[0] };
}

test(
  "keepWorktree:false —— 跑完删树，登记册不留记录",
  withIsolatedHome(async () => {
    const repo = makeRepo();
    try {
      const { manager, runId, worktree } = await runIsolated(repo, false);
      assert.equal(manager.getRun(runId)?.status, "completed");
      assert.ok(worktree, "agent 应当在 worktree 目录里跑");
      assert.notEqual(worktree, repo, "worktree 目录不是仓库根");
      assert.equal(existsSync(worktree as string), false, "keepWorktree:false 必须删掉工作树");

      assert.deepEqual(await readWorktreeRecords(repo), [], "删掉的树不该留在登记册");
      const listed = await listWorktrees(repo);
      assert.equal(listed.ok, true);
      assert.deepEqual(listed.rows, []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }),
);

test(
  "keepWorktree:true —— 保留工作树并标 kept，归属标签记着是哪次调用",
  withIsolatedHome(async () => {
    const repo = makeRepo();
    try {
      const { runId, worktree } = await runIsolated(repo, true);
      assert.equal(existsSync(worktree as string), true, "keepWorktree:true 必须保留工作树");

      const records = await readWorktreeRecords(repo);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.state, "kept");
      assert.equal(records[0]!.path, worktree);
      assert.equal(records[0]!.owner?.runId, runId);
      assert.equal(records[0]!.owner?.label, "A");

      const listed = await listWorktrees(repo);
      assert.equal(listed.ok, true);
      if (!listed.ok) return;
      assert.equal(listed.rows.length, 1);
      assert.equal(listed.rows[0]!.path, worktree);
      assert.equal(listed.rows[0]!.deletable, true);
      assert.equal(listed.rows[0]!.mergeable, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }),
);

test(
  "worktree 工具：list 盘点 / prune 按 id 删 / 入参校验",
  withIsolatedHome(async () => {
    const repo = makeRepo();
    try {
      const { worktree } = await runIsolated(repo, true);
      const tool = createWorktreeTool({ getCwd: () => repo });
      const exec = (params: Record<string, unknown>, ctx: unknown = {}) =>
        (tool.execute as any)("wt-call", params, undefined, undefined, ctx);

      const listed = await exec({ action: "list" });
      const text = listed.content[0].text as string;
      assert.match(text, /action=list result=ok worktrees=1/);
      const row = (listed.details as { worktrees: Array<{ id: string; path: string }> }).worktrees[0]!;
      assert.equal(row.path, worktree);
      assert.match(text, new RegExp(row.id));

      const missingIds = await exec({ action: "prune" });
      assert.match(missingIds.content[0].text, /reason=ids-required/);

      const unconfirmed = await exec({ action: "prune", ids: [row.id] });
      assert.match(unconfirmed.content[0].text, /reason=confirmation-required/);
      assert.equal(existsSync(worktree as string), true, "无确认通道时不得删除");

      const pruned = await exec({ action: "prune", ids: [row.id] }, {
        hasUI: true,
        ui: { confirm: async () => true },
      });
      assert.match(pruned.content[0].text, /action=prune result=ok deleted=1/);
      assert.equal(existsSync(worktree as string), false);
      assert.deepEqual(await readWorktreeRecords(repo), []);

      const again = await exec({ action: "list" });
      assert.match(again.content[0].text, /action=list result=ok worktrees=0/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }),
);

test(
  "worktree 工具：非 git 目录报 not-git-repository 而不是抛错",
  withIsolatedHome(async () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-nogit-"));
    try {
      const tool = createWorktreeTool({ getCwd: () => dir });
      const result = await (tool.execute as any)("wt-call", { action: "list" }, undefined, undefined, {});
      assert.match(result.content[0].text, /result=error reason=not-git-repository/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }),
);

test(
  "/worktree 斜杠命令：列出不确认；prune 未确认不删、确认后被删",
  withIsolatedHome(async () => {
    const repo = makeRepo();
    try {
      const { worktree } = await runIsolated(repo, true);
      const record = (await readWorktreeRecords(repo))[0]!;

      const h = makeCommandRegistryPi();
      registerWorktreeCommands(h.pi, { getCwd: () => repo });
      const command = h.commands.find((c) => c.name === "worktree")!;

      const { ctx, notified } = makeNotifyCtx();
      await command.handler("", ctx);
      assert.match(h.sent.at(-1)!.content!, /id\t状态\t判定/);
      assert.match(h.sent.at(-1)!.content!, /kept/);

      await command.handler("bogus", ctx);
      assert.match(notified.at(-1)!.message, /用法：\/worktree/);

      let confirmed = 0;
      (ctx.ui as unknown as { confirm: (t: string, m: string) => Promise<boolean> }).confirm = async () => {
        confirmed++;
        return false;
      };
      await command.handler(`prune ${record.id}`, ctx);
      assert.equal(confirmed, 1);
      assert.match(notified.at(-1)!.message, /已取消/);
      assert.equal(existsSync(worktree as string), true);

      (ctx.ui as unknown as { confirm: (t: string, m: string) => Promise<boolean> }).confirm = async () => true;
      await command.handler(`prune ${record.id}`, ctx);
      assert.match(h.sent.at(-1)!.content!, /已删除 1 棵 worktree/);
      assert.equal(existsSync(worktree as string), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }),
);
