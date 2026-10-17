/** 待办解耦 + 子目录硬切 — 设计 v1.1.1 §9 AC（MF1–MF4）。 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  formatPlanArtefact,
  listPlanArtefacts,
  listPlanArtefactsDetailed,
  loadPlanArtefact,
  materializePlan,
  parsePlanArtefact,
  planRelativePath,
  syncArtefactFromDispatchPlan,
  workflowScriptRelativePath,
  DISPATCH_OPEN_TODOS,
} from "../src/plan/artefact/index.js";
import { classifyDispatchChoice } from "../src/plan/session/turn.js";
import {
  advanceCurrent,
  loadTodos,
  setTodoDone,
  setYolo,
  syncTodosFromTasks,
  todosRelativePath,
} from "../src/plan/todos/index.js";
import { stripTodoSection } from "../src/plan/artefact/format.js";
import { sha256Text } from "../src/policy/index.js";
import { runExplicitApproveFlow } from "../src/plan/session/turn.js";
import type { PlanSessionState } from "../src/plan/session/persist.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "plan-todos-"));
}

test("AC1：新计划仅 <id>/plan.md + workflow.js；md 无待办节", () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "演示",
      tasks: [{ description: "一步", label: "T1" }],
      script: "plan",
      agentsNote: "",
      design: "d",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "演示", plan, null);
    assert.equal(a.path, planRelativePath(a.planId));
    assert.match(a.path, /\.pi\/plans\/[^/]+\/plan\.md$/);
    assert.equal(existsSync(join(cwd, a.path)), true);
    assert.equal(existsSync(join(cwd, workflowScriptRelativePath(a.planId))), true);
    assert.equal(existsSync(join(cwd, todosRelativePath(a.planId))), true);
    const md = readFileSync(join(cwd, a.path), "utf8");
    assert.doesNotMatch(md, /##\s*待办/);
    assert.equal("todos" in a, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC2：勾选只改 store；契约 rev 不变", () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }, { description: "b", label: "B" }],
      script: "plan",
      agentsNote: "",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    const todos = loadTodos(cwd, a.planId);
    assert.equal(todos.items.length, 2);
    setTodoDone(cwd, a.planId, todos.items[0].id, true);
    const again = loadPlanArtefact(cwd, a.planId)!;
    assert.equal(again.rev, a.rev);
    assert.equal(loadTodos(cwd, a.planId).items[0].done, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF1：仅改 todos → contentSha/rev 不变；残留 ## 待办不进 sha", () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
      design: "des",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    const pack1 = materializePlan(a, { projectRoot: cwd });
    const sha1 = pack1.capsule!.planRef.contentSha256;
    const todos = loadTodos(cwd, a.planId);
    setTodoDone(cwd, a.planId, todos.items[0].id, true);
    setYolo(cwd, a.planId, true);
    const pack2 = materializePlan(loadPlanArtefact(cwd, a.planId)!, { projectRoot: cwd });
    assert.equal(pack2.capsule!.planRef.contentSha256, sha1);
    assert.equal(pack2.planRef.rev, a.rev);

    // 手插残留 ## 待办到磁盘：strip 后 sha 仍应等于无该节的契约
    const abs = join(cwd, a.path);
    const raw = readFileSync(abs, "utf8");
    writeFileSync(abs, raw.replace("## 分发草稿", "## 待办\n- [x] ghost\n\n## 分发草稿"), "utf8");
    const stripped = stripTodoSection(readFileSync(abs, "utf8"));
    assert.doesNotMatch(stripped, /ghost/);
    const pack3 = materializePlan(loadPlanArtefact(cwd, a.planId)!, { projectRoot: cwd });
    assert.equal(pack3.capsule!.planRef.contentSha256, sha256Text(stripped));
    // format 无待办节时与 strip 后一致（允许 updated 等头字段随 load 变——用 format 对比 strip 语义）
    assert.doesNotMatch(formatPlanArtefact(loadPlanArtefact(cwd, a.planId)!), /##\s*待办/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF2：yolo/下一项零次 materialize；classify todos 不等于 dispatch", () => {
  assert.equal(classifyDispatchChoice(DISPATCH_OPEN_TODOS), "todos");
  assert.equal(classifyDispatchChoice("批准分发 x@1"), "dispatch");
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }, { description: "b", label: "B" }],
      script: "plan",
      agentsNote: "",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    setYolo(cwd, a.planId, true);
    const before = readFileSync(join(cwd, workflowScriptRelativePath(a.planId)), "utf8");
    advanceCurrent(cwd, a.planId);
    const after = readFileSync(join(cwd, workflowScriptRelativePath(a.planId)), "utf8");
    assert.equal(before, after);
    assert.equal(loadPlanArtefact(cwd, a.planId)!.rev, a.rev);
    assert.equal(loadTodos(cwd, a.planId).yolo, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF3：核对待办关面板后必须再入 select；rev 漂移提示；不自动 dispatch", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    let artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    const session: PlanSessionState = {
      task: "t",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: artefact.planId,
      planPath: artefact.path,
      planRev: artefact.rev,
    };
    let approveSelects = 0;
    const ui = {
      notify: () => {},
      select: async (_prompt: string, options: string[]) => {
        if (options.includes(DISPATCH_OPEN_TODOS)) {
          approveSelects += 1;
          if (approveSelects === 1) return DISPATCH_OPEN_TODOS;
          return "留在规划模式";
        }
        // 待办面板：直接完成核对
        return "完成核对";
      },
      editor: async () => undefined,
      input: async () => undefined,
    };
    const pi = { sendMessage: () => {} } as any;
    await runExplicitApproveFlow(
      { ui: ui as any, hasUI: true },
      session,
      artefact,
      {
        pi,
        getManager: () => ({ getRun: () => undefined, listRuns: () => [], resume: async () => false }) as any,
        getCwd: () => cwd,
        getStorage: () => undefined,
        persistSession: () => {},
      },
    );
    assert.ok(approveSelects >= 2, `expected re-enter select, got ${approveSelects}`);
    // 无 startInBackground：manager mock 无该方法，若误调会抛
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF3：面板期 rev+1 → 漂移提示后标签含新 rev", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    let artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    const session: PlanSessionState = {
      task: "t",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: artefact.planId,
      planPath: artefact.path,
      planRev: artefact.rev,
    };
    const notifies: string[] = [];
    let approveSelects = 0;
    const ui = {
      notify: (m: string) => {
        notifies.push(m);
      },
      select: async (_prompt: string, options: string[]) => {
        if (options.includes(DISPATCH_OPEN_TODOS)) {
          approveSelects += 1;
          if (approveSelects === 1) {
            const bumped = syncArtefactFromDispatchPlan(
              cwd,
              "t",
              { ...plan, tasks: [{ description: "a", label: "A" }, { description: "b", label: "B" }] },
              loadPlanArtefact(cwd, artefact.planId),
            );
            assert.equal(bumped.rev, artefact.rev + 1);
            return DISPATCH_OPEN_TODOS;
          }
          const approve = options.find((o) => o.startsWith("批准分发 "));
          assert.ok(approve && approve.includes(`@${artefact.rev + 1}`), String(approve));
          return "留在规划模式";
        }
        return "完成核对";
      },
      editor: async () => undefined,
      input: async () => undefined,
    };
    await runExplicitApproveFlow(
      { ui: ui as any, hasUI: true },
      session,
      artefact,
      {
        pi: { sendMessage: () => {} } as any,
        getManager: () => ({ getRun: () => undefined, listRuns: () => [], resume: async () => false }) as any,
        getCwd: () => cwd,
        getStorage: () => undefined,
        persistSession: () => {},
      },
    );
    assert.ok(notifies.some((n) => n.includes("rev 已变")), notifies.join("|"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF4：仅平铺 → list 空+warning；load undefined；新 sync 只子目录", () => {
  const cwd = tmp();
  try {
    mkdirSync(join(cwd, ".pi/plans"), { recursive: true });
    writeFileSync(
      join(cwd, ".pi/plans/legacy.md"),
      formatPlanArtefact({
        planId: "legacy",
        rev: 1,
        task: "旧",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        budget: {},
        phases: [],
        design: "",
        files: [],
        tasks: [{ description: "x" }],
        agentsNote: "",
        scriptTemplate: "plan",
        path: ".pi/plans/legacy.md",
      }),
      "utf8",
    );
    assert.equal(loadPlanArtefact(cwd, "legacy"), undefined);
    assert.equal(loadPlanArtefact(cwd, ".pi/plans/legacy.md"), undefined);
    const detailed = listPlanArtefactsDetailed(cwd);
    assert.equal(detailed.plans.length, 0);
    assert.ok(detailed.flatWarning?.includes("legacy"));
    assert.equal(listPlanArtefacts(cwd).length, 0);

    const a = syncArtefactFromDispatchPlan(
      cwd,
      "新",
      { task: "新", tasks: [{ description: "y" }], script: "plan", agentsNote: "" },
      null,
    );
    assert.match(a.path, /\/plan\.md$/);
    assert.doesNotMatch(a.path, /\.pi\/plans\/[^/]+\.md$/);
    assert.equal(existsSync(join(cwd, a.path)), true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC8：同 text 双 task → done 不串（taskKey 优先）", () => {
  const cwd = tmp();
  try {
    const planId = "dup";
    mkdirSync(join(cwd, ".pi/plans/dup"), { recursive: true });
    const s1 = syncTodosFromTasks(cwd, planId, 1, [
      { description: "same", label: "L1" },
      { description: "same", label: "L2" },
    ]);
    setTodoDone(cwd, planId, s1.items[0].id, true);
    const s2 = syncTodosFromTasks(cwd, planId, 2, [
      { description: "same", label: "L1" },
      { description: "same", label: "L2" },
    ]);
    assert.equal(s2.items[0].done, true);
    assert.equal(s2.items[1].done, false);
    // 碰撞：无 label 时同 text 不串
    const s3 = syncTodosFromTasks(cwd, "dup2", 1, [
      { description: "same" },
      { description: "same" },
    ]);
    setTodoDone(cwd, "dup2", s3.items[0].id, true);
    const s4 = syncTodosFromTasks(cwd, "dup2", 2, [
      { description: "same" },
      { description: "same" },
    ]);
    assert.equal(s4.items.filter((i) => i.done).length, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("parse 忽略残留 ## 待办；format 永不写出", () => {
  const md = `---
planId: x
rev: 1
task: t
created: 2026-01-01T00:00:00.000Z
updated: 2026-01-01T00:00:00.000Z
---

# 计划：t

## 待办
- [x] should ignore

## 分发草稿
Tasks:
1. only-task
Script: plan
`;
  const doc = parsePlanArtefact(md, { path: ".pi/plans/x/plan.md", planId: "x" });
  assert.equal("todos" in doc, false);
  assert.equal(doc.tasks[0]?.description, "only-task");
  assert.doesNotMatch(formatPlanArtefact(doc), /##\s*待办/);
});
