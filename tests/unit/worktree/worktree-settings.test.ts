import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  defaultWorktreeSettings,
  loadWorktreeSettings,
  normalizeWorktreeSettings,
  projectWorktreeSettingsPath,
  saveWorktreeSettings,
  userWorktreeSettingsPath,
} from "../../../src/worktree/settings/index.js";

function withHome(run: (home: string, project: string) => void): void {
  const home = mkdtempSync(join(tmpdir(), "ptau-worktree-home-"));
  const project = mkdtempSync(join(tmpdir(), "ptau-worktree-proj-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  try {
    run(home, project);
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
}

function writeSettings(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

test("worktree 设置默认不强制，路径独立于 workflow", () => {
  withHome((home, project) => {
    assert.deepEqual(loadWorktreeSettings(project), defaultWorktreeSettings());
    assert.deepEqual(defaultWorktreeSettings(), { required: false });
    assert.equal(userWorktreeSettingsPath(), join(home, "worktree", "settings.json"));
    assert.equal(projectWorktreeSettingsPath(project), join(project, ".pi", "worktree", "settings.json"));
  });
});

test("worktree 设置项目级覆盖全局级，保存与运行中修改立即生效", () => {
  withHome((_home, project) => {
    writeSettings(userWorktreeSettingsPath(), { required: true });
    assert.equal(loadWorktreeSettings(project).required, true, "全局级生效");

    writeSettings(projectWorktreeSettingsPath(project), { required: false });
    assert.equal(loadWorktreeSettings(project).required, false, "项目级覆盖全局级");

    saveWorktreeSettings(project, { required: true });
    assert.equal(loadWorktreeSettings(project).required, true, "保存后立即读到");

    writeSettings(projectWorktreeSettingsPath(project), {});
    assert.equal(loadWorktreeSettings(project).required, true, "项目清空后回落全局级");
  });
});

test("worktree 设置形状校验：未知键与非布尔 required 报错", () => {
  for (const input of [null, [], { extra: true }, { required: "yes" }, { required: 1 }]) {
    assert.throws(() => normalizeWorktreeSettings(input, "where"), /where/, JSON.stringify(input));
  }
  assert.deepEqual(normalizeWorktreeSettings({ required: true }), { required: true });
});
