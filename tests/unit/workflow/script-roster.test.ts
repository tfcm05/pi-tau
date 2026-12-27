/**
 * 静态 roster：脚本/args 声明了哪些 agent、还没派发的是哪些。
 *
 * 为什么需要它：顺序 `await agent(...)` 的脚本在时间点上只有当前一步真实存在，
 * 面板若只数已派发的调用，就会显示成「只有第一个阶段有一个 agent」。roster 不改
 * 执行、不进 journal，只让「声明过的全貌」可见。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { derivePlannedAgents, pendingPlannedAgents } from "../../../src/workflow/infra/runtime/roster.js";
import { createWorkflowSnapshot } from "../../../src/workflow/infra/runtime/snapshot.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { renderPanel } from "../../../src/workflow/ui/panel.js";
import { parseWorkflowScript } from "../../../src/workflow/index.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";
import { waitStatus } from "../../helpers/run.js";
import { withTempCwd } from "../../helpers/temp.js";

const SEQUENTIAL = `export const meta = { name: 'seq', description: 'sequential' }
phase('Scan')
const a = await agent('scan', { label: 'Scan' })
phase('Fix')
const b = await agent('fix', { label: 'Fix', agentType: 'Implement' })
phase('Report')
const c = await agent('report', { label: 'Report' })
return { a, b, c }`;

test("顺序 await 的脚本也能给出完整 roster（含阶段）", () => {
  const roster = derivePlannedAgents({ script: SEQUENTIAL });

  assert.equal(roster.source, "script");
  assert.equal(roster.dynamic, false);
  assert.deepEqual(
    roster.rows.map((row) => [row.label, row.phase, row.agentType]),
    [
      ["Scan", "Scan", undefined],
      ["Fix", "Fix", "Implement"],
      ["Report", "Report", undefined],
    ],
  );
});

test("args.tasks 优先于文本扫描（内置 plan 模板路径）", () => {
  const roster = derivePlannedAgents({
    tasks: [
      { description: "scan", label: "Scan" },
      { description: "fix", agentType: "Implement" },
    ],
    script: SEQUENTIAL,
  });

  assert.equal(roster.source, "args");
  assert.deepEqual(
    roster.rows.map((row) => [row.label, row.agentType]),
    [
      ["Scan", undefined],
      ["Task-2", "Implement"],
    ],
  );
});

test("动态 label 只给下限，并标记 dynamic", () => {
  const script = `export const meta = { name: 'dyn', description: 'dyn' }
const items = [1, 2, 3]
const out = await parallel(items.map((i) => () => agent('go', { label: \`Task-\${i}\` })))
return out`;

  const roster = derivePlannedAgents({ script });

  assert.equal(roster.dynamic, true);
  assert.equal(roster.rows.length, 1, "只认字面量可数的那一个调用点");
  assert.equal(roster.rows[0]?.label, "Task-1", "缺字面量时退化成序号标签");
});

test("pending 按 label 认领已派发的行，不重复抵消", () => {
  const roster = derivePlannedAgents({ script: SEQUENTIAL });

  assert.deepEqual(
    pendingPlannedAgents(roster.rows, ["Scan"]).map((row) => row.label),
    ["Fix", "Report"],
  );
  // 同名 label 出现两次时只抵消一条。
  const dup = derivePlannedAgents({
    script: `export const meta = { name: 'dup', description: 'dup' }
const a = await agent('x', { label: 'Same' })
const b = await agent('y', { label: 'Same' })
return { a, b }`,
  });
  assert.equal(pendingPlannedAgents(dup.rows, ["Same"]).length, 1);
});

test("没有声明时快照不带 roster 键（旧持久化形状不变）", () => {
  const meta = { name: "plain", description: "plain" };
  const bare = createWorkflowSnapshot(meta);
  assert.equal("plannedAgents" in bare, false);
  assert.equal("plannedTotal" in bare, false);

  const roster = derivePlannedAgents({ script: SEQUENTIAL });
  const withRoster = createWorkflowSnapshot(meta, { rows: roster.rows, dynamic: roster.dynamic });
  assert.equal(withRoster.plannedTotal, 3);
  assert.equal(withRoster.plannedDynamic, false);
  assert.deepEqual(
    withRoster.plannedAgents?.map((row) => row.label),
    ["Scan", "Fix", "Report"],
  );
});

test("roster 不进 agent 统计：快照的 done/total 仍只看已派发", () => {
  const roster = derivePlannedAgents({ script: SEQUENTIAL });
  const snapshot = createWorkflowSnapshot(
    { name: "seq", description: "sequential" },
    { rows: roster.rows, dynamic: roster.dynamic },
  );

  assert.equal(snapshot.agentCount, 0);
  assert.equal(snapshot.agents.length, 0);
  assert.equal(snapshot.plannedTotal, 3);
});

test("脚本解析失败时不抛异常、只是没有 roster", () => {
  const roster = derivePlannedAgents({ script: "not a workflow at all" });
  assert.equal(roster.source, "none");
  assert.deepEqual(roster.rows, []);
  // 防御：解析器本身仍会拒绝这段脚本，roster 只是不该把它变成第二个错误源。
  assert.throws(() => parseWorkflowScript("not a workflow at all"));
});

test("真跑顺序脚本：面板在跑第一个 agent 时就能看到全部待派发行", async () => {
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-roster-home-")), async () => {
    await withTempCwd(async (cwd) => {
      let release: (() => void) | undefined;
      let calls = 0;
      const agent = {
        async run(prompt: string) {
          calls += 1;
          if (calls === 1) await new Promise<void>((resolve) => (release = resolve));
          return `done:${prompt}`;
        },
      };
      const manager = new WorkflowManager({ cwd, agent });
      manager.on("error", () => {});

      const script = `export const meta = { name: 'seq_live', description: 'three steps' }
const a = await agent('a', { label: 'Scan' })
const b = await agent('b', { label: 'Fix' })
return { a, b }`;
      const { runId, promise } = manager.startInBackground(script, undefined);
      promise.catch(() => {});

      // 两件事都要等到：roster 在构造时就落好，而 agent 行要等它真的被派发。
      // 只等 roster 会在「脚本还没走到第一个 await」时就读到 agentCount=0。
      for (let i = 0; i < 400; i++) {
        const live = manager.getRun(runId)?.snapshot;
        if (live?.plannedAgents?.length && live.agents.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const snapshot = manager.getRun(runId)?.snapshot;
      assert.deepEqual(
        snapshot?.plannedAgents?.map((row) => row.label),
        ["Scan", "Fix"],
        "脚本里还没 await 到的 agent 也该出现在静态清单里",
      );
      assert.equal(snapshot?.plannedTotal, 2);
      // 静态行不是 agent：派发计数仍只认真正在跑的调用。
      assert.equal(snapshot?.agentCount, 1);
      assert.equal(snapshot?.agents.length, 1);

      release?.();
      await waitStatus(manager, runId, "completed");
      const final = manager.getRun(runId)?.snapshot;
      assert.equal(final?.plannedTotal, 2, "跑完之后静态清单不该消失");
      assert.equal(final?.agentCount, 2);
    })();
  });
});

test("面板紧凑行同时给出「已派发」与「计划」两个数", () => {
  const script = `export const meta = { name: 'roster_panel', description: 'three steps' }
const a = await agent('a', { label: 'Scan' })
const b = await agent('b', { label: 'Fix' })
const c = await agent('c', { label: 'Report' })
return { a, b, c }`;
  const { meta } = parseWorkflowScript(script);
  const { rows, dynamic } = derivePlannedAgents({ script });
  const snapshot = createWorkflowSnapshot(meta, { rows, dynamic });
  snapshot.agents.push({ callId: "r:0", label: "Scan", status: "running" } as never);
  snapshot.agentCount = 1;

  // 直接跑真面板渲染，而不是在测试里重抄一遍数字格式。
  const manager = {
    listRuns: () => [
      { runId: "r", workflowName: meta.name, status: "running", pendingDelivery: false },
    ],
    getRun: () => ({ runId: "r", status: "running", snapshot }),
  };
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const row = () => renderPanel(manager as never, theme as never).find((line) => line.includes(meta.name)) ?? "";

  assert.match(row(), /0\/1 个 agent/, "已派发计数仍按真实 agent 行（派 1 个、完成 0 个）");
  assert.match(row(), /计划 3（2 待派发）/, "面板必须给出脚本声明的全貌");

  for (const label of ["Fix", "Report"]) {
    snapshot.agents.push({ callId: `r:${snapshot.agents.length}`, label, status: "done" } as never);
  }
  snapshot.agentCount = 3;
  assert.match(row(), /\/3 个 agent/);
  assert.doesNotMatch(row(), /待派发/, "全部派发后不再显示待派发");
});
