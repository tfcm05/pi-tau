/**
 * workflow 只组合底层状态：沙箱来自当前会话临时策略，worktree 仍读自己的持久设置；
 * 不落盘的沙箱策略文件不再影响调用。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSandboxPolicyStore } from "../../../src/sandbox/session-policy.js";
import { callWorkspaceIdentity, resolveCallWorkspace } from "../../../src/workflow/dispatch/call-workspace.js";

function withProject(run: (root: string) => void): () => void {
  return () => {
    const home = mkdtempSync(join(tmpdir(), "ptau-call-home-"));
    const root = mkdtempSync(join(tmpdir(), "ptau-call-proj-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = home;
    try {
      run(root);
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

test("调用工作区取值：沙箱来自当前会话策略，worktree 仍读项目设置", withProject((root) => {
  const worktreePath = join(root, ".pi", "worktree", "settings.json");
  const legacySandboxPath = join(root, ".pi", "sandbox", "settings.json");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeJson(worktreePath, { required: false });
  // 旧的落盘沙箱设置即使存在也必须被忽略。
  writeJson(legacySandboxPath, { net: "public-http", bash: "deny", readRootExtra: ["sub"] });

  const policy = createSandboxPolicyStore();
  const first = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.equal(first.net, "deny");
  assert.equal(first.bash, "allow");
  assert.equal(first.worktreeRequired, false);
  const realRoot = realpathSync(root);
  assert.deepEqual(first.sandbox.readRoot, [realRoot]);
  assert.deepEqual(first.sandbox.writeRoot, [realRoot]);

  policy.set({ net: "public-http", bash: "deny", readRootExtra: ["sub"], writeRootExtra: ["sub"] });
  const second = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.equal(second.net, "public-http");
  assert.equal(second.bash, "deny");
  assert.ok(second.sandbox.readRoot.includes(join(realRoot, "sub")));
  assert.ok(second.sandbox.writeRoot.includes(join(realRoot, "sub")));
  assert.equal(existsSync(legacySandboxPath), true, "旧文件存在也不参与解析");

  writeJson(worktreePath, { required: true });
  assert.throws(
    () => resolveCallWorkspace(root, root, undefined, policy.get()),
    /requires an owned Git worktree/,
  );

  writeJson(worktreePath, { required: false });
  policy.set({ net: "deny", bash: "allow", readRootExtra: [], writeRootExtra: [] });
  const third = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.equal(third.net, "deny");
  assert.equal(third.bash, "allow");
  assert.deepEqual(third.sandbox.readRoot, [realRoot], "清空额外根后只剩项目根");
}));

test("工作区身份摘要覆盖沙箱档位与 worktree 强制项", withProject((root) => {
  const policy = createSandboxPolicyStore();
  const before = resolveCallWorkspace(root, root, undefined, policy.get());
  policy.set({ net: "public-http" });
  const publicNet = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.notEqual(callWorkspaceIdentity(before, true), callWorkspaceIdentity(publicNet, true));
  assert.equal(callWorkspaceIdentity(before, false), callWorkspaceIdentity(publicNet, false), "未采用沙箱时 net 不影响该调用");
  policy.set({ bash: "deny" });
  const denyBash = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.notEqual(callWorkspaceIdentity(publicNet, true), callWorkspaceIdentity(denyBash, true));
  policy.set({ mode: "container", image: "img:v1" });
  const container = resolveCallWorkspace(root, root, undefined, policy.get());
  assert.notEqual(callWorkspaceIdentity(denyBash, true), callWorkspaceIdentity(container, true));

  writeJson(join(root, ".pi", "worktree", "settings.json"), { required: true });
  const owned = resolveCallWorkspace(root, root, root, policy.get());
  assert.notEqual(callWorkspaceIdentity(container, true), callWorkspaceIdentity(owned, true), "worktreeRequired 变化应改变身份");
}));
