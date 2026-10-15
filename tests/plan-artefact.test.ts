/** 规划产物：落盘、rev、materialize 交接、批准绑定。 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approveLabelFor,
  formatPlanArtefact,
  matchesApprovedRef,
  materializePlan,
  needsClarification,
  parsePlanArtefact,
  savedNameForPlan,
  syncArtefactFromDispatchPlan,
} from "../src/plan/artefact/index.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";

test("needsClarification: 短任务跳过，长/多子句要问", () => {
  assert.equal(needsClarification("修 bug"), false);
  assert.equal(
    needsClarification("审计 src/routes/ 下所有路由，并且分别检查鉴权与 CSRF，同时给出修复建议"),
    true,
  );
});

test("sync 写入 .pi/plans 且内容变更时 rev+1", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-art-"));
  try {
    const plan1: DispatchPlan = {
      task: "修解析",
      tasks: [{ description: "写测试" }],
      script: "plan",
      agentsNote: "",
      design: "先测后改",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "修解析", plan1, null);
    assert.equal(a.rev, 1);
    assert.match(a.path, /\.pi\/plans\//);
    const disk = readFileSync(join(cwd, a.path), "utf8");
    assert.match(disk, /planId:/);
    assert.match(disk, /写测试/);

    const plan2: DispatchPlan = {
      ...plan1,
      tasks: [{ description: "写测试" }, { description: "改实现" }],
    };
    const b = syncArtefactFromDispatchPlan(cwd, "修解析", plan2, a);
    assert.equal(b.planId, a.planId);
    assert.equal(b.rev, 2);

    const c = syncArtefactFromDispatchPlan(cwd, "修解析", plan2, b);
    assert.equal(c.rev, 2); // 无变更不升 rev
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("materialize 产出 saved 名、脚本与 args.planRef", () => {
  const doc = parsePlanArtefact(
    formatPlanArtefact({
      planId: "demo-plan",
      rev: 4,
      task: "演示",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      budget: { tokenBudget: 12000, maxAgents: 8 },
      phases: [{ title: "Scan" }, { title: "Fix" }],
      design: "简",
      todos: [{ text: "一步", done: false, fileRef: "src/a.ts" }],
      files: ["src/a.ts"],
      tasks: [{ description: "改 a", agentType: "Implement" }],
      agentsNote: "- Implement: 改代码",
      scriptTemplate: "plan",
      path: ".pi/plans/demo-plan.md",
    }),
    { path: ".pi/plans/demo-plan.md", planId: "demo-plan", task: "演示" },
  );
  const pack = materializePlan(doc);
  assert.equal(pack.savedName, savedNameForPlan("demo-plan"));
  assert.ok(pack.capsule?.capsuleId);
  assert.equal(pack.args.capsuleId, pack.capsule?.capsuleId);
  assert.equal(pack.planRef.rev, 4);
  assert.equal((pack.args.planRef as { planId: string }).planId, "demo-plan");
  assert.equal(pack.tokenBudget, 12000);
  assert.equal(pack.maxAgents, 8);
  assert.match(pack.script, /name: "plan--demo-plan"/);
  assert.match(pack.script, /Scan/);
});

test("批准文案必须钉住当前 planId@rev", () => {
  const doc = {
    planId: "x",
    rev: 2,
    task: "t",
    createdAt: "",
    updatedAt: "",
    budget: {},
    phases: [],
    design: "",
    todos: [],
    files: [],
    tasks: [{ description: "a" }],
    agentsNote: "",
    scriptTemplate: "plan",
    path: ".pi/plans/x.md",
  };
  assert.equal(approveLabelFor(doc), "批准分发 x@2");
  assert.equal(matchesApprovedRef("批准分发 x@2", doc), true);
  assert.equal(matchesApprovedRef("批准分发 x@1", doc), false);
  assert.equal(matchesApprovedRef("立即分发（本轮）", doc), false);
});
