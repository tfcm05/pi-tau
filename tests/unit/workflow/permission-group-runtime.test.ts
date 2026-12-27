/**
 * 子代理权限组设置与直接 run 的 worktree.required 强制：设置每次派发重新读取，
 * 运行中修改对下一次调用/工具调用生效；worktree 强制不依赖是否走受管 boundary。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runWorkflow } from "../../../src/workflow/index.js";

function withProject(fn: (root: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "ptau-perm-group-home-"));
    const root = mkdtempSync(join(tmpdir(), "ptau-perm-group-proj-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = home;
    try {
      await fn(root);
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

const oneAgentScript = `export const meta = { name: 'perm-group', description: 'perm group' }
const r = await agent('x')
return { r }`;

test("permissionGroup 由 workflow 设置声明，未设置用默认组，运行中修改实时生效", withProject(async (root) => {
  const settingsPath = join(root, ".pi", "workflows", "settings.json");
  writeJson(join(root, ".pi", "permission", "rules", "rules.json"), {
    rules: [
      { id: "research-deny", action: "deny", match: { name: "read" } },
      { id: "other-deny", action: "deny", match: { name: "write" } },
    ],
    groups: [
      { name: "main", rules: [] },
      { name: "research", rules: ["research-deny"] },
      { name: "other", rules: ["other-deny"] },
    ],
  });
  writeJson(settingsPath, { permissionGroup: "research" });

  const seen: string[][] = [];
  const initial: string[][] = [];
  let switched = false;
  const agent = {
    async run(_prompt: string, options?: {
      permissionRules?: Array<{ id: string }>;
      resolvePermissionRules?: () => Array<{ id: string }>;
    }) {
      initial.push((options?.permissionRules ?? []).map((rule) => rule.id));
      const resolve = options?.resolvePermissionRules;
      if (!resolve) throw new Error("runner must receive resolvePermissionRules");
      seen.push(resolve().map((rule) => rule.id));
      if (!switched) {
        switched = true;
        // 运行中改项目设置：同一 attempt 的下一次调用读取到新的规则组。
        writeJson(settingsPath, { permissionGroup: "other" });
        seen.push(resolve().map((rule) => rule.id));
      }
      return "ok";
    },
  };

  await runWorkflow(oneAgentScript, { agent, cwd: root, persistLogs: false });
  assert.equal(initial[0]?.[0], "research-deny", "显式设置选择了对应组");
  assert.ok(initial[0]?.includes("ask-workflow"), "子代理也合并内置默认规则");
  assert.deepEqual(seen.map((ids) => ids[0]), ["research-deny", "other-deny"], "运行中修改设置后下一次调用立即生效");

  rmSync(settingsPath, { force: true });
  const defaultSeen: string[][] = [];
  const defaultAgent = {
    async run(_prompt: string, options?: { permissionRules?: Array<{ id: string }> }) {
      defaultSeen.push((options?.permissionRules ?? []).map((rule) => rule.id));
      return "ok";
    },
  };
  await runWorkflow(oneAgentScript, { agent: defaultAgent, cwd: root, persistLogs: false });
  assert.equal(defaultSeen[0]?.[0], "research-deny", "未设置时使用第一个非 main 组");
  assert.ok(defaultSeen[0]?.includes("ask-workflow"), "缺省组同样合并内置默认规则");
}));

test("直接 runWorkflow（无 boundary、未采用沙箱）也强制执行 worktree.required", withProject(async (root) => {
  writeJson(join(root, ".pi", "worktree", "settings.json"), { required: true });
  let invoked = false;
  const agent = {
    async run() {
      invoked = true;
      return "ok";
    },
  };
  await assert.rejects(
    () => runWorkflow(oneAgentScript, { agent, cwd: root, persistLogs: false }),
    /requires an owned Git worktree/,
  );
  assert.equal(invoked, false, "worktree 强制必须在派发前拒绝");
}));

test("直接 runWorkflow 的旧 journal 在权限组变化后不得复用", withProject(async (root) => {
  const settingsPath = join(root, ".pi", "workflows", "settings.json");
  writeJson(join(root, ".pi", "permission", "rules", "rules.json"), {
    rules: [
      { id: "research-deny", action: "deny", match: { name: "read" } },
      { id: "other-deny", action: "deny", match: { name: "write" } },
    ],
    groups: [
      { name: "research", rules: ["research-deny"] },
      { name: "other", rules: ["other-deny"] },
    ],
  });
  writeJson(settingsPath, { permissionGroup: "research" });
  const journal = new Map<string, import("../../../src/workflow/index.js").JournalEntry>();
  let calls = 0;
  const first = await runWorkflow<{ r: string }>(oneAgentScript, {
    agent: { async run() { calls++; return "cached"; } },
    cwd: root,
    runId: "direct-replay-boundary",
    persistLogs: false,
    onAgentJournal: (entry) => journal.set(`${entry.runId ?? "direct-replay-boundary"}:${entry.index}`, entry),
  });
  assert.equal(first.result.r, "cached");

  writeJson(settingsPath, { permissionGroup: "other" });
  const second = await runWorkflow<{ r: string }>(oneAgentScript, {
    agent: { async run() { calls++; return "fresh"; } },
    cwd: root,
    runId: "direct-replay-boundary",
    replayJournal: journal,
    persistLogs: false,
  });
  assert.equal(calls, 2, "权限组变化后旧 journal 不能重放");
  assert.equal(second.result.r, "fresh");
}));
