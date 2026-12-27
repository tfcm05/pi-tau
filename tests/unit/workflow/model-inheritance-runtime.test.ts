/**
 * `inheritMainModel` 的接线：设置文件 → `loadWorkflowSettings` → `resolveManagerConfig` → `AgentRunner`。
 *
 * 档位/继承的**解析**已在 `tests/unit/workflow/model-resolution.test.ts` 单测。这里只钉住另一半：
 * 用户设置真的变成了 manager 配置里的布尔值，以及脚本显式 `model:` 不会被任何一层吞掉。
 *
 * 为什么不在这里断言「agent 实际拿到哪个 model」：测试桩替换的是整个 `AgentRunner`，
 * 而档位解析发生在 runner 内部（`resolveAgentModelSpec` → `createAgentSession` 的
 * `model` 字段）。从桩里看到的 `options.model` 只反映脚本/阶段路由传入的值，
 * 拿它断言继承结果会得到假结论。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveManagerConfig } from "../../../src/workflow/manager/config.js";
import { loadWorkflowSettings } from "../../../src/workflow/infra/persistence/settings.js";

test("设置文件里的 inheritMainModel 变成 manager 配置", () => {
  const home = mkdtempSync(join(tmpdir(), "tier-home-"));
  // 设置文件在 <agentDir>/workflows/ 下：PI_CODING_AGENT_DIR 指向 .pi，而非 workflows 本身。
  const agentDir = join(home, ".pi");
  mkdirSync(join(agentDir, "workflows"), { recursive: true });
  writeFileSync(
    join(agentDir, "workflows", "settings.json"),
    JSON.stringify({ inheritMainModel: true }),
    "utf8",
  );

  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const settings = loadWorkflowSettings();
    assert.equal(settings.inheritMainModel, true);
    assert.equal(resolveManagerConfig({ inheritMainModel: settings.inheritMainModel }).inheritMainModel, true);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("缺省时 inheritMainModel 为 false（不静默继承）", () => {
  assert.equal(resolveManagerConfig({}).inheritMainModel, false);
});

test("脚本显式 model 原样送达 agent，不被配置覆盖", async () => {
  const { WorkflowManager } = await import("../../../src/workflow/manager/manager.js");
  const cwd = mkdtempSync(join(tmpdir(), "tier-cwd-"));
  const seen: Array<string | undefined> = [];
  const manager = new WorkflowManager({
    cwd,
    inheritMainModel: true,
    mainModel: "prov/main-model",
    agent: {
      async run(_prompt: string, options?: { model?: string }) {
        seen.push(options?.model);
        return "ok";
      },
    },
  } as never);

  const script = [
    "export const meta = { name: 'tier', description: 'd' }",
    "const a = await agent('go', { label: 'A', model: 'prov/explicit' })",
    "return { a }",
  ].join("\n");
  await manager.startInBackground(script).promise;
  assert.deepEqual(seen, ["prov/explicit"]);
});
