/**
 * 内置 plan 模式的可移植性：任务没写 [agentType:] 时，不得要求存在某个 agent 定义。
 *
 * 回归背景：`patterns/plan/index.ts` 曾经硬写 `agentType: t.agentType || 'Implement'`。
 * `agent()` 对未知 agentType 是 fatal（AGENT_TYPE_NOT_FOUND），所以只有恰好装了
 * `~/.pi/agent/agents/Implement.md` 的机器才跑得起来；其余机器第一轮分发直接报废，
 * 而规划提示词还写着「Default agentType is Implement」，等于教模型踩这个坑。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatePlanWorkflow } from "../../../src/workflow/patterns/plan/index.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { waitStatus } from "../../helpers/run.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

const usage = { input: 10, output: 5, total: 15 };
const agent = { async run(prompt: string) { return { text: `did: ${prompt.slice(0, 20)}`, usage }; } };

test(
  "内置 plan 脚本在没有任何 agent 定义时也能跑完（任务未指定 agentType）",
  withIsolatedHome(async (cwd) => {
    const manager = new WorkflowManager({ cwd, agent: agent as never });
    const run = await manager.startInBackground(generatePlanWorkflow(), {
      tasks: [{ description: "第一步" }, { description: "第二步" }],
      context: "共享上下文",
    });

    await waitStatus(manager, run.runId, "completed");
    const snapshot = manager.getRun(run.runId)?.snapshot;
    assert.equal(snapshot?.agentCount, 2, "两个任务都要派发成功");
    assert.deepEqual(
      snapshot?.agents.map((a) => a.status),
      ["done", "done"],
      "未指定 agentType 时走默认工具与模型，不得因未注册而失败",
    );
  }),
);

test(
  "agentType 的 fail-closed 边界：已注册能跑，未注册立刻失败",
  withIsolatedHome(async (cwd) => {
    // 用真的定义文件走真的加载路径（WorkflowManager 没有注入注册表的选项）。
    mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "agents", "Probe.md"), "---\nname: Probe\ndescription: 探针\n---\n\n只做一件事。\n", "utf8");
    const manager = new WorkflowManager({ cwd, agent: agent as never });

    const good = await manager.startInBackground(generatePlanWorkflow(), {
      tasks: [{ description: "带类型", agentType: "Probe" }],
    });
    await waitStatus(manager, good.runId, "completed");

    const bad = await manager.startInBackground(generatePlanWorkflow(), {
      tasks: [{ description: "拼错类型", agentType: "Nope" }],
    });
    await waitStatus(manager, bad.runId, "failed");
    assert.match(
      String(manager.getRun(bad.runId)?.error ?? ""),
      /unknown agentType "Nope"/,
      "未注册的 agentType 必须让分发失败，而不是静默用默认工具",
    );
  }),
);
