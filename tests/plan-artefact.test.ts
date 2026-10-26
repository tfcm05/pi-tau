/** 规划产物：落盘、rev、materialize 交接、批准绑定。 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  approveLabelFor,
  formatApproveSummary,
  formatTodosStatusLine,
  formatPlanArtefact,
  matchesApprovedRef,
  materializePlan,
  needsClarification,
  parsePlanArtefact,
  savedNameForPlan,
  syncArtefactFromDispatchPlan,
  workflowScriptRelativePath,
  writeWorkflowScript,
} from "../src/plan/artefact/index.js";
import { todosRelativePath } from "../src/plan/todos/index.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";
import { isPlanningArtefactPath } from "../src/plan/host-policy/write.js";
import { sha256Text } from "../src/sealed-tool-policy/index.js";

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
    const wfPath = join(cwd, workflowScriptRelativePath(a.planId));
    assert.equal(existsSync(wfPath), true);
    assert.match(readFileSync(wfPath, "utf8"), /export const meta/);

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

test("materialize 产出 saved 名、脚本与 args.planRef，并落盘可审 .workflow.js", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-mat-"));
  try {
    const doc = parsePlanArtefact(
      formatPlanArtefact({
        planId: "demo-plan",
        rev: 4,
        task: "演示",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        budget: { tokenBudget: 12000, costBudget: 3.5, maxAgents: 8 },
        phases: [{ title: "Scan" }, { title: "Fix" }],
        design: "简",
        files: ["src/a.ts"],
        tasks: [{ description: "改 a", agentType: "Implement" }],
        agentsNote: "- Implement: 改代码",
        scriptTemplate: "plan",
        path: ".pi/plans/demo-plan/plan.md",
      }),
      { path: ".pi/plans/demo-plan/plan.md", planId: "demo-plan", task: "演示" },
    );
    const pack = materializePlan(doc, { projectRoot: cwd });
    assert.equal(pack.savedName, savedNameForPlan("demo-plan"));
    assert.ok(pack.capsule?.capsuleId);
    assert.equal(pack.args.capsuleId, pack.capsule?.capsuleId);
    assert.equal(pack.planRef.rev, 4);
    assert.equal((pack.args.planRef as { planId: string }).planId, "demo-plan");
    assert.equal(pack.tokenBudget, 12000);
    assert.equal(pack.costBudget, 3.5);
    assert.equal(pack.maxAgents, 8);
    assert.match(pack.script, /name: "plan--demo-plan"/);
    assert.match(pack.script, /Scan/);
    assert.equal(pack.workflowScriptPath, workflowScriptRelativePath("demo-plan"));
    assert.match(readFileSync(join(cwd, pack.workflowScriptPath), "utf8"), /Scan/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("materialize 优先使用人手改过的 .workflow.js", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-edit-"));
  try {
    const doc = {
      planId: "edited",
      rev: 1,
      task: "t",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      budget: {},
      phases: [{ title: "Dispatch" }],
      design: "",
      files: [],
      tasks: [{ description: "a" }],
      agentsNote: "",
      scriptTemplate: "plan",
      path: ".pi/plans/edited/plan.md",
    };
    const custom = `export const meta = { name: "custom-edited", description: "hand", phases: [{ title: "Hand" }] };
return { ok: true };
`;
    writeWorkflowScript(cwd, "edited", custom);
    const pack = materializePlan(doc, { projectRoot: cwd });
    assert.match(pack.script, /custom-edited/);
    assert.match(pack.script, /Hand/);
    assert.doesNotMatch(pack.script, /plan--edited/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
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
    files: [],
    tasks: [{ description: "a" }],
    agentsNote: "",
    scriptTemplate: "plan",
    path: ".pi/plans/x/plan.md",
  };
  assert.equal(approveLabelFor(doc), "批准分发 x@2");
  assert.equal(matchesApprovedRef("批准分发 x@2", doc), true);
  assert.equal(matchesApprovedRef("批准分发 x@1", doc), false);
  assert.equal(matchesApprovedRef("立即分发（本轮）", doc), false);
  const summary = formatApproveSummary(doc);
  assert.match(summary, /计划 x@2/);
  assert.doesNotMatch(summary, /待办/);
  assert.doesNotMatch(summary, /自动级联/);
});

test("/plan show 待办块含清单与自动级联；损坏 fail-closed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-show-todos-"));
  try {
    const doc = {
      planId: "x",
      rev: 2,
      task: "t",
      createdAt: "",
      updatedAt: "",
      budget: {},
      phases: [],
      design: "",
      files: [],
      tasks: [{ description: "a" }],
      agentsNote: "",
      scriptTemplate: "plan",
      path: ".pi/plans/x/plan.md",
    };
    assert.equal(formatTodosStatusLine(doc), "待办：无");
    assert.equal(formatTodosStatusLine(doc, cwd), "待办：无");

    const abs = join(cwd, todosRelativePath("x"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(
      abs,
      `${JSON.stringify({
        v: 2,
        planId: "x",
        revAtSync: 1,
        items: [
          { id: "a", text: "写测试", done: true },
          { id: "b", text: "改 slash", done: false },
        ],
        currentIndex: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        yolo: true,
      }, null, 2)}\n`,
      "utf8",
    );
    const block = formatTodosStatusLine(doc, cwd);
    assert.match(block, /待办：1\/2 已勾选，尚余 1 项（待办相对契约落后）/);
    assert.match(block, /级联：开/);
    assert.match(block, /分发权限：开/);
    assert.match(block, /✓ 写测试/);
    assert.match(block, /○ 改 slash ←/);

    writeFileSync(abs, "{not json", "utf8");
    assert.equal(formatTodosStatusLine(doc, cwd), "待办：不可用");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("materialize：无尾 NL 人手脚本两次签发同 scriptSha256 且等于磁盘", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-nl-"));
  try {
    const doc = {
      planId: "nl-hash",
      rev: 1,
      task: "t",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      budget: {},
      phases: [{ title: "Dispatch" }],
      design: "",
      files: [],
      tasks: [{ description: "a" }],
      agentsNote: "",
      scriptTemplate: "plan",
      path: ".pi/plans/nl-hash/plan.md",
    };
    // 人手落盘：故意无尾换行，绕过 writeWorkflowScript
    const custom = `export const meta = { name: "nl-hand", description: "hand", phases: [{ title: "Hand" }] };
return { ok: true };`;
    assert.equal(custom.endsWith("\n"), false);
    const abs = join(cwd, workflowScriptRelativePath("nl-hash"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, custom, "utf8");

    const pack1 = materializePlan(doc, { projectRoot: cwd });
    const pack2 = materializePlan(doc, { projectRoot: cwd });
    const disk = readFileSync(join(cwd, pack1.workflowScriptPath!), "utf8");
    assert.ok(disk.endsWith("\n"));
    assert.equal(pack1.script, disk);
    assert.equal(pack1.capsule!.script.scriptSha256, pack2.capsule!.script.scriptSha256);
    assert.equal(pack1.capsule!.script.scriptSha256, sha256Text(disk));
    assert.match(pack1.script, /nl-hand/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("materialize：首次生成（无磁盘源）两次签发 scriptSha256 稳定", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-gen-nl-"));
  try {
    const doc = {
      planId: "gen-nl",
      rev: 1,
      task: "演示",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      budget: {},
      phases: [{ title: "Scan" }],
      design: "",
      files: [],
      tasks: [{ description: "a" }],
      agentsNote: "",
      scriptTemplate: "plan",
      path: ".pi/plans/gen-nl/plan.md",
    };
    const pack1 = materializePlan(doc, { projectRoot: cwd });
    const pack2 = materializePlan(doc, { projectRoot: cwd });
    const disk = readFileSync(join(cwd, pack1.workflowScriptPath!), "utf8");
    assert.ok(disk.endsWith("\n"));
    assert.equal(pack1.script, disk);
    assert.equal(pack1.capsule!.script.scriptSha256, pack2.capsule!.script.scriptSha256);
    assert.equal(pack1.capsule!.script.scriptSha256, sha256Text(disk));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("sync 无变更：保留人手改过的 .workflow.js", () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-sync-keep-"));
  try {
    const plan1: DispatchPlan = {
      task: "修解析",
      tasks: [{ description: "写测试" }],
      script: "plan",
      agentsNote: "",
      design: "先测后改",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "修解析", plan1, null);
    const wfPath = join(cwd, workflowScriptRelativePath(a.planId));
    const hand = `export const meta = { name: "hand-kept", description: "x", phases: [] };
return 1;
`;
    writeFileSync(wfPath, hand, "utf8");
    const b = syncArtefactFromDispatchPlan(cwd, "修解析", plan1, a);
    assert.equal(b.rev, a.rev);
    assert.equal(readFileSync(wfPath, "utf8"), hand);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("write 策略仅放行子目录 plan.md / workflow.js / todos.json（拒平铺）", () => {
  const cwd = "/tmp/plan-write-root";
  assert.equal(isPlanningArtefactPath(".pi/plans/demo/plan.md", cwd), true);
  assert.equal(isPlanningArtefactPath(".pi/plans/demo/workflow.js", cwd), true);
  assert.equal(isPlanningArtefactPath(".pi/plans/demo/todos.json", cwd), true);
  // 硬切：拒平铺与嵌套 *.workflow.js
  assert.equal(isPlanningArtefactPath(".pi/plans/demo.md", cwd), false);
  assert.equal(isPlanningArtefactPath(".pi/plans/demo.workflow.js", cwd), false);
  assert.equal(isPlanningArtefactPath(".pi/plans/team/a.workflow.js", cwd), false);
  assert.equal(isPlanningArtefactPath(".pi/plans/demo/extra.md", cwd), false);
  assert.equal(isPlanningArtefactPath(".pi/plans/demo.js", cwd), false);
  assert.equal(isPlanningArtefactPath("src/demo.workflow.js", cwd), false);
});

test("frontmatter costBudget：parse/format/materialize 往返", () => {
  const md = formatPlanArtefact({
    planId: "cost-fm",
    rev: 1,
    task: "带成本",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    budget: { tokenBudget: 1000, costBudget: 2.25, maxAgents: 4 },
    phases: [],
    design: "",
    files: [],
    tasks: [{ description: "跑成本预算检查" }],
    agentsNote: "",
    scriptTemplate: "plan",
    path: ".pi/plans/cost-fm/plan.md",
  });
  assert.match(md, /costBudget: 2\.25/);
  const doc = parsePlanArtefact(md, { path: ".pi/plans/cost-fm/plan.md", planId: "cost-fm", task: "带成本" });
  assert.equal(doc.budget.costBudget, 2.25);
  assert.equal(doc.budget.tokenBudget, 1000);
  const cwd = mkdtempSync(join(tmpdir(), "plan-cost-fm-"));
  try {
    mkdirSync(join(cwd, ".pi/plans/cost-fm"), { recursive: true });
    writeFileSync(join(cwd, ".pi/plans/cost-fm/plan.md"), md, "utf8");
    const pack = materializePlan(doc, { projectRoot: cwd });
    assert.equal(pack.costBudget, 2.25);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
