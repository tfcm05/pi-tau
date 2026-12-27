/**
 * infra/persistence/settings.ts 单测：三级设置的合并顺序与保存去向。
 *
 * 这个文件此前没有任何测试，而它恰好是最容易静默写坏的一类模块——
 * `loadWorkflowSettings` 里少写一行 `const globalSettings = ...` 也照样
 * 通过 typecheck 之外的任何人工检查，直到有人真的去读设置。本套件把
 * 合并顺序、损坏文件容错、以及「仓内文件永不成为保存目的地」三条锁住。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, resolve } from "node:path";
import { withFakeHome } from "../../helpers/fake-home.js";
import {
  getProjectLocalWorkflowSettingsPath,
  getWorkflowProjectSettingsPath,
  getWorkflowSettingsPath,
  loadWorkflowSettings,
  saveWorkflowSettings,
  saveWorkflowSettingsForCwd,
} from "../../../src/workflow/infra/persistence/settings.js";
import { getModelTierConfigPath } from "../../../src/workflow/infra/models/tier.js";

/** 在临时 home 下跑一段用例，避免碰到真实的 ~/.pi/workflows。 */
function inTempHome(fn: (paths: { home: string; cwd: string; globalPath: string }) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-dwf-settings-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  try {
    const home = join(dir, "home");
    const cwd = join(dir, "project");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    withFakeHome(home, () => fn({ home, cwd, globalPath: getWorkflowSettingsPath() }));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

test("全局设置路径落在 ~/.pi/workflows/settings.json", () => {
  inTempHome(({ home, globalPath }) => {
    assert.equal(globalPath, join(home, normalize(".pi/workflows/settings.json")));
  });
});

test("PI_CODING_AGENT_DIR 把设置和档位改到该配置目录下的 workflows", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dwf-agent-dir-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = dir;
    assert.equal(getWorkflowSettingsPath(), join(dir, "workflows", "settings.json"));
    assert.equal(getModelTierConfigPath(), join(dir, "workflows", "model-tiers.json"));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("仓内路径相对于传入的 cwd，不向上搜索父目录", () => {
  const cwd = join("some", "project");
  assert.equal(
    getProjectLocalWorkflowSettingsPath(cwd),
    resolve(cwd, ".pi", "workflows", "settings.json"),
  );
  // 仓内路径与外部项目覆盖路径是两回事：后者在 home 下、按 cwd 派生键隔离，
  // 前者就在仓里。二者都以 cwd 为输入，故必须显式区分。
  assert.notEqual(getProjectLocalWorkflowSettingsPath(cwd), getWorkflowProjectSettingsPath(cwd));
});

test("只给 settingsPath 时读到的就是该文件的全局设置", () => {
  inTempHome(({ globalPath }) => {
    saveWorkflowSettings({ defaultAgentTimeoutMs: 120_000, persistAgentSessions: true }, globalPath);
    // 不带 cwd ⇒ 不掺入任何项目层。这一条正是 globalSettings 漏声明时会红的地方。
    assert.deepEqual(loadWorkflowSettings(globalPath), {
      defaultAgentTimeoutMs: 120_000,
      persistAgentSessions: true,
    });
    assert.deepEqual(loadWorkflowSettings({ settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 120_000,
      persistAgentSessions: true,
    });
  });
});

test("三级合并：全局 → 仓内本地 → 外部项目覆盖，后者胜出且互不吞掉对方的键", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    const projectPath = getWorkflowProjectSettingsPath(cwd);

    saveWorkflowSettings({ defaultAgentTimeoutMs: 600_000, persistAgentSessions: true }, globalPath);

    // 仓内文件覆盖全局的同一个键，并贡献自己的键。
    writeJson(localPath, { persistAgentSessions: false, excludeSubagentTools: ["recursive_orchestrator"] });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 600_000,
      persistAgentSessions: false,
      excludeSubagentTools: ["recursive_orchestrator"],
    });

    // 用户自己的项目覆盖仍然压过仓里带下来的默认值——仓库不能反向夺走用户的设置。
    writeJson(projectPath, { persistAgentSessions: true, deliveredResultMaxChars: 700 });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 600_000,
      persistAgentSessions: true,
      excludeSubagentTools: ["recursive_orchestrator"],
      deliveredResultMaxChars: 700,
    });
  });
});

test("仓内文件缺失或损坏都被忽略，不影响其余层级", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    saveWorkflowSettings({ defaultAgentTimeoutMs: 60_000 }, globalPath);
    writeJson(getWorkflowProjectSettingsPath(cwd), { persistAgentSessions: true });

    // 缺失。
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 60_000,
      persistAgentSessions: true,
    });

    // 损坏：解析失败按 {} 处理，不是把整个加载抛掉。
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, "{ not json");
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 60_000,
      persistAgentSessions: true,
    });

    // 合法 JSON 但形状不对（数组 / null / 标量）同样归零。
    for (const value of [[], null, 42, "nope"]) {
      writeFileSync(localPath, JSON.stringify(value));
      assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
        defaultAgentTimeoutMs: 60_000,
        persistAgentSessions: true,
      });
    }

    // 仓内文件里的未知键与越界值会被 normalizeSettings 丢掉，而不是原样透传。
    writeJson(localPath, { persistAgentSessions: "yes", unknownKey: 1, defaultConcurrency: 9_999 });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      defaultAgentTimeoutMs: 60_000,
      persistAgentSessions: true,
      defaultConcurrency: 16, // MAX_CONCURRENCY
    });
  });
});

test("显式 projectLocalSettingsPath 无需 cwd 也能生效", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = join(cwd, "repo-settings.json");
    saveWorkflowSettings({ defaultAgentTimeoutMs: 600_000 }, globalPath);
    writeJson(localPath, { defaultAgentTimeoutMs: 30_000 });

    assert.deepEqual(loadWorkflowSettings({ settingsPath: globalPath, projectLocalSettingsPath: localPath }), {
      defaultAgentTimeoutMs: 30_000,
    });
  });
});

test("默认保存到全局；scope=project 保存到外部项目覆盖，仓内文件永不成为目的地", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    const projectPath = getWorkflowProjectSettingsPath(cwd);

    // 仓里预先放一份默认值，随后所有保存都必须绕开它。
    writeJson(localPath, { defaultAgentTimeoutMs: 111 });
    const before = readFileSync(localPath, "utf-8");

    saveWorkflowSettings({ persistAgentSessions: true }, { cwd, settingsPath: globalPath });
    assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf-8")), { persistAgentSessions: true });

    saveWorkflowSettings({ persistAgentSessions: false }, { cwd, settingsPath: globalPath, scope: "project" });
    assert.deepEqual(JSON.parse(readFileSync(projectPath, "utf-8")), { persistAgentSessions: false });

    // 关键不变式：用户的设置绝不写进仓内文件——那会把个人偏好提交进版本库。
    assert.equal(readFileSync(localPath, "utf-8"), before, "仓内设置文件必须一字未动");
  });
});

test("saveWorkflowSettingsForCwd 同步更新已有的项目覆盖，但不新建仓内文件", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    const projectPath = getWorkflowProjectSettingsPath(cwd);
    writeJson(localPath, { defaultAgentTimeoutMs: 111 });
    const before = readFileSync(localPath, "utf-8");

    // 尚无项目覆盖文件时：只落到全局。
    saveWorkflowSettingsForCwd({ persistAgentSessions: true }, cwd);
    assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf-8")), { persistAgentSessions: true });
    assert.throws(() => readFileSync(projectPath, "utf-8"), "不应凭空创建项目覆盖文件");

    // 已有项目覆盖文件时：一并镜像过去。
    writeJson(projectPath, { deliveredResultMaxChars: 500 });
    saveWorkflowSettingsForCwd({ persistAgentSessions: false }, cwd);
    assert.deepEqual(JSON.parse(readFileSync(globalPath, "utf-8")), { persistAgentSessions: false });
    assert.deepEqual(JSON.parse(readFileSync(projectPath, "utf-8")), {
      deliveredResultMaxChars: 500,
      persistAgentSessions: false,
    });

    assert.equal(readFileSync(localPath, "utf-8"), before, "仓内设置文件必须一字未动");
  });
});

test("合并是按已知键浅覆盖，null 能显式取消预算并盖住低层级的值", () => {
  inTempHome(({ cwd, globalPath }) => {
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    writeJson(localPath, { defaultTokenBudget: 500_000 });
    saveWorkflowSettings({ defaultTokenBudget: 100_000 }, globalPath);
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), { defaultTokenBudget: 500_000 });

    // 高层级的 null 明确表示「无预算」，必须压过低层级的具体数值
    // （normalizeSettings 只在 null 分支保留，缺省才是「未设置」）。
    saveWorkflowSettings({ defaultTokenBudget: null }, { cwd, settingsPath: globalPath, scope: "project" });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), { defaultTokenBudget: null });
  });
});


test("subagentExtensionPaths 过滤递归编排扩展，保留普通扩展", () => {
  inTempHome(({ cwd, globalPath }) => {
    writeJson(globalPath, {
      subagentExtensionPaths: [
        // 保留：普通子代理扩展。
        "npm:pi-readseek",
        "npm:@ff-labs/pi-fff",
        "npm:pi-hermes-memory",
        // 丢弃：裸包名、scoped、npm: 前缀、以及“路径的某一段”。
        "npm:pi-tau",
        "npm:workflow",
        "npm:pi-subagents",
        "npm:@scope/pi-subagents",
        "/home/user/pi-extensions/pi-tau",
        "/opt/vendor/pi-subagents/dist/index.js",
      ],
    });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
      subagentExtensionPaths: ["npm:pi-readseek", "npm:@ff-labs/pi-fff", "npm:pi-hermes-memory"],
    });

    // 全是递归编排扩展时该键整个消失（不是留下空数组），否则
    // SharedResourceLoaderCache 会看到 length>0 而误判为“需要隔离子代理”。
    writeJson(globalPath, { subagentExtensionPaths: ["npm:workflow", "npm:pi-subagents"] });
    assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {});
  });
});
