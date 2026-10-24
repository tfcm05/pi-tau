/** 待办解耦 + 级联×分发权限两闸 — AC / R-MF1 / R-MF2。 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  approveLabelFor,
  DISPATCH_RESUME_LAST,
  formatPlanArtefact,
  listPlanArtefacts,
  listPlanArtefactsDetailed,
  loadPlanArtefact,
  materializePlan,
  parsePlanArtefact,
  planRelativePath,
  resolveApprovedPlan,
  syncArtefactFromDispatchPlan,
  workflowScriptRelativePath,
} from "../src/plan/artefact/index.js";
import {
  canAutoDispatch,
  canYoloAutoDispatch,
  classifyDispatchChoice,
  approveSelectOptions,
  DISPATCH_STAY,
  DISPATCH_AUTO_CASCADE,
  DISPATCH_ENABLE_CASCADE,
  DISPATCH_ENABLE_CASCADE_AND_AUTO,
  DISPATCH_ENABLE_AUTO,
  DISPATCH_REVISE,
  runExplicitApproveFlow,
  runPlanTurn,
} from "../src/plan/session/turn.js";
import { __dispatchTestHooks } from "../src/plan/session/dispatch.js";
import { registerPlanMode } from "../src/plan/session/register.js";
import {
  advanceCurrent,
  loadTodos,
  loadTodosWithMeta,
  setCascade,
  setGates,
  setTodoDone,
  setYolo,
  syncTodosFromTasks,
  todosRelativePath,
  YOLO_ENABLE_CONFIRM_PHRASE,
  YOLO_HEADLESS_FLAG,
  YOLO_LEGACY_CLEARED_NOTIFY,
  YOLO_V2_MIGRATED_NOTIFY,
} from "../src/plan/todos/index.js";
import { stripTodoSection } from "../src/plan/artefact/format.js";
import { capsulesDir, listCapsuleFiles, readCapsule, sha256Text } from "../src/policy/index.js";
import type { PlanSessionState } from "../src/plan/session/persist.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";
import { parsePlanSlashArgs } from "../src/plan/session/slash.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";

function assistantText(text: string) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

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

    const abs = join(cwd, a.path);
    const raw = readFileSync(abs, "utf8");
    writeFileSync(abs, raw.replace("## 分发草稿", "## 待办\n- [x] ghost\n\n## 分发草稿"), "utf8");
    const stripped = stripTodoSection(readFileSync(abs, "utf8"));
    assert.doesNotMatch(stripped, /ghost/);
    const pack3 = materializePlan(loadPlanArtefact(cwd, a.planId)!, { projectRoot: cwd });
    assert.equal(pack3.capsule!.planRef.contentSha256, sha256Text(stripped));
    assert.doesNotMatch(formatPlanArtefact(loadPlanArtefact(cwd, a.planId)!), /##\s*待办/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("勾选/下一项零次 materialize；classify 无 todos/cascade", () => {
  assert.equal(classifyDispatchChoice("先核对待办"), "stay");
  assert.equal(classifyDispatchChoice("级联（结果回传后继续规划并再弹批准）"), "stay");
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批准 select 无核对待办/留在规划；含批准/开启级联·自动分发/修改（+可选重跑）", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    const artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    const session: PlanSessionState = {
      task: "t",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: artefact.planId,
      planPath: artefact.path,
      planRev: artefact.rev,
      lastFailedRunId: "run-fail",
    };
    let seen: string[] | undefined;
    await runExplicitApproveFlow(
      {
        ui: {
          notify: () => {},
          select: async (prompt: string, options: string[]) => {
            seen = options;
            assert.doesNotMatch(prompt, /待办：/);
            assert.doesNotMatch(prompt, /自动级联/);
            assert.doesNotMatch(prompt, /留在规划/);
            return undefined;
          },
          editor: async () => undefined,
        } as any,
        hasUI: true,
      },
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
    assert.deepEqual(seen, [
      approveLabelFor(artefact),
      DISPATCH_RESUME_LAST,
      DISPATCH_ENABLE_CASCADE,
      DISPATCH_REVISE,
    ]);
    assert.deepEqual(approveSelectOptions(artefact, { lastFailedRunId: "run-fail" }), seen);
    for (const dead of [
      DISPATCH_STAY,
      DISPATCH_AUTO_CASCADE,
      DISPATCH_ENABLE_CASCADE_AND_AUTO,
      "立即分发（本轮）",
      "先核对待办",
      "级联（结果回传后继续规划并再弹批准）",
    ]) {
      assert.ok(!seen!.includes(dead), dead);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("选择框取消（select 返回 undefined）不分发", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    const artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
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
    let started = 0;
    await runExplicitApproveFlow(
      {
        ui: {
          notify: () => {},
          select: async () => undefined,
          editor: async () => undefined,
        } as any,
        hasUI: true,
      },
      session,
      artefact,
      {
        pi: { sendMessage: () => {} } as any,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            resume: async () => false,
            startInBackground: async () => {
              started += 1;
              return { runId: "r1" };
            },
          }) as any,
        getCwd: () => cwd,
        getStorage: () => undefined,
        persistSession: () => {},
      },
    );
    assert.equal(started, 0);
    assert.equal(session.round, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批准框选开启级联：确认取消则不分发、不开启", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    const artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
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
    let started = 0;
    await runExplicitApproveFlow(
      {
        ui: {
          notify: () => {},
          select: async () => DISPATCH_ENABLE_CASCADE,
          confirm: async () => false,
          editor: async () => undefined,
        } as any,
        hasUI: true,
      },
      session,
      artefact,
      {
        pi: { sendMessage: () => {} } as any,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            resume: async () => false,
            startInBackground: async () => {
              started += 1;
              return { runId: "r1" };
            },
          }) as any,
        getCwd: () => cwd,
        getStorage: () => undefined,
        persistSession: () => {},
      },
    );
    assert.equal(started, 0);
    assert.equal(loadTodos(cwd, artefact.planId).cascade, false);
    assert.equal(session.round, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批准框选开启级联：todos 损坏则不分发、不开启", async () => {
  const cwd = tmp();
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }],
      script: "plan",
      agentsNote: "",
    };
    const artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    writeFileSync(join(cwd, todosRelativePath(artefact.planId)), "{not json", "utf8");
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
    let started = 0;
    const notes: string[] = [];
    await runExplicitApproveFlow(
      {
        ui: {
          notify: (msg: string) => {
            notes.push(msg);
          },
          select: async () => DISPATCH_ENABLE_CASCADE,
          confirm: async () => {
            throw new Error("confirm must not run when todos are corrupt");
          },
          editor: async () => undefined,
        } as any,
        hasUI: true,
      },
      session,
      artefact,
      {
        pi: { sendMessage: () => {} } as any,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            resume: async () => false,
            startInBackground: async () => {
              started += 1;
              return { runId: "r1" };
            },
          }) as any,
        getCwd: () => cwd,
        getStorage: () => undefined,
        persistSession: () => {},
      },
    );
    assert.equal(started, 0);
    assert.match(notes.join("\n"), /待办拒载/);
    assert.throws(() => loadTodos(cwd, artefact.planId));
    assert.equal(session.round, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("批准框选开启级联：确认后仅开级联并分发本轮", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-approve-cascade-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const plan: DispatchPlan = {
        task: "t",
        tasks: [{ description: "a", label: "A" }],
        script: "plan",
        agentsNote: "",
      };
      const artefact = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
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
      let started = 0;
      await runExplicitApproveFlow(
        {
          ui: {
            notify: () => {},
            select: async () => DISPATCH_ENABLE_CASCADE,
            confirm: async () => true,
            editor: async () => undefined,
          } as any,
          hasUI: true,
        },
        session,
        artefact,
        {
          pi: { sendMessage: () => {} } as any,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              resume: async () => false,
              startInBackground: () => {
                started += 1;
                return { runId: "r1" };
              },
            }) as any,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as any,
          persistSession: () => {},
        },
      );
      assert.equal(started, 1);
      assert.equal(loadTodos(cwd, artefact.planId).cascade, true);
      assert.equal(loadTodos(cwd, artefact.planId).dispatchPerm, false);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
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

test("workflow-result + cascade → advanceCurrent；0× materialize（本回合无 Tasks）", async () => {
  const cwd = tmp();
  const realMaterialize = __dispatchTestHooks.materializePlan;
  const materializeSpy = mock.fn((...args: Parameters<typeof realMaterialize>) => realMaterialize(...args));
  __dispatchTestHooks.materializePlan = materializeSpy as typeof realMaterialize;
  try {
    const plan: DispatchPlan = {
      task: "t",
      tasks: [{ description: "a", label: "A" }, { description: "b", label: "B" }],
      script: "plan",
      agentsNote: "",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    setYolo(cwd, a.planId, true);
    const beforeIdx = loadTodos(cwd, a.planId).currentIndex;
    const startInBackground = mock.fn(() => ({ runId: "should-not" }));
    const notifies: string[] = [];
    const session: PlanSessionState = {
      task: "t",
      cascade: false,
      round: 1,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
      activeRunId: "prev-run",
    };
    await runPlanTurn(
      {
        messages: [
          { role: "user", customType: "workflow-result", content: "ok" },
          assistantText("继续下一轮规划，本轮不写 Tasks。"),
        ],
      } as never,
      {
        hasUI: true,
        ui: {
          notify: (m: string) => notifies.push(m),
          select: async () => {
            throw new Error("approve select must not run on workflow-result cascade path");
          },
          setStatus: () => {},
          editor: async () => "",
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({
            getRun: () => ({ status: "completed" }),
            listRuns: () => [{ runId: "prev-run", status: "completed" }],
            startInBackground,
          }) as never,
        getCwd: () => cwd,
        getStorage: () =>
          ({
            save: () => {
              throw new Error("storage.save must not run");
            },
          }) as never,
        exitPlan: () => {
          throw new Error("exit must not run");
        },
        persistSession: () => {},
      },
    );
    assert.equal(materializeSpy.mock.callCount(), 0, "materializePlan must not run");
    assert.equal(startInBackground.mock.callCount(), 0, "startInBackground must not run");
    assert.ok(notifies.some((n) => /级联：已推进/.test(n)), notifies.join("|"));
    assert.notEqual(loadTodos(cwd, a.planId).currentIndex, beforeIdx);
    assert.equal(session.activeRunId, undefined);
  } finally {
    __dispatchTestHooks.materializePlan = realMaterialize;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC3：两闸开 + hasUI===true + Tasks sync → 1× dispatch（不弹 select）", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-yolo-auto-"));
  const realMaterialize = __dispatchTestHooks.materializePlan;
  const materializeSpy = mock.fn((...args: Parameters<typeof realMaterialize>) => realMaterialize(...args));
  __dispatchTestHooks.materializePlan = materializeSpy as typeof realMaterialize;
  try {
    await withFakeHomeAsync(home, async () => {
      const a = syncArtefactFromDispatchPlan(
        cwd,
        "yolo自动",
        {
          task: "yolo自动",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      setYolo(cwd, a.planId, true);
      assert.equal(canAutoDispatch(true, true, true), true);
      assert.equal(canAutoDispatch(undefined, true, true), false);
      const session: PlanSessionState = {
        task: "yolo自动",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: a.planId,
        planPath: a.path,
        planRev: a.rev,
      };
      const started: string[] = [];
      const selects: number[] = [];
      await runPlanTurn(
        { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
        {
          hasUI: true,
          ui: {
            notify: () => {},
            select: async () => {
              selects.push(1);
              return undefined;
            },
            setStatus: () => {},
            editor: async () => "",
          },
        } as unknown as ExtensionContext,
        {
          pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
          session,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              startInBackground: () => {
                started.push("yes");
                return { runId: "yolo-run" };
              },
            }) as never,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as never,
          exitPlan: () => {},
          persistSession: () => {},
        },
      );
      assert.equal(selects.length, 0, "two gates must skip approve select");
      assert.equal(started.length, 1);
      assert.ok(materializeSpy.mock.callCount() >= 1);
      assert.equal(session.activeRunId, "yolo-run");
      const approved = resolveApprovedPlan(cwd, { planId: a.planId }, capsulesDir(cwd));
      assert.equal(approved.ok, true, approved.ok ? "" : approved.reason);
      if (approved.ok) assert.equal(approved.capsule.issuer, "auto-dispatch");
    });
  } finally {
    __dispatchTestHooks.materializePlan = realMaterialize;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("闸关 + HEADLESS → capsule issuer 为 headless-auto", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-headless-issuer-"));
  const prev = process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH = "1";
  try {
    await withFakeHomeAsync(home, async () => {
      const a = syncArtefactFromDispatchPlan(
        cwd,
        "无头issuer",
        {
          task: "无头issuer",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      // 两闸保持默认关
      assert.equal(loadTodos(cwd, a.planId).cascade, false);
      assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
      const started: string[] = [];
      const session: PlanSessionState = {
        task: "无头issuer",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: a.planId,
        planPath: a.path,
        planRev: a.rev,
      };
      await runPlanTurn(
        { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
        {
          hasUI: false,
          ui: { notify: () => {}, select: async () => undefined, setStatus: () => {}, editor: async () => "" },
        } as unknown as ExtensionContext,
        {
          pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
          session,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              startInBackground: () => {
                started.push("yes");
                return { runId: "headless-run" };
              },
            }) as never,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as never,
          exitPlan: () => {},
          persistSession: () => {},
        },
      );
      assert.equal(started.length, 1);
      const rows = listCapsuleFiles(capsulesDir(cwd)).filter((r) => r.parseOk);
      assert.equal(rows.length, 1);
      assert.equal(readCapsule(rows[0]!.path).issuer, "headless-auto");
    });
  } finally {
    if (prev === undefined) delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
    else process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH = prev;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("AC5：两闸开 + 无 UI + 无 HEADLESS → 不自动批", async () => {
  const cwd = tmp();
  const prev = process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "无头yolo",
      { task: "无头yolo", tasks: [{ description: "一步" }], script: "plan", agentsNote: "", design: "d" },
      null,
    );
    setYolo(cwd, a.planId, true);
    assert.equal(canAutoDispatch(false, true, true, "stay"), false);
    const notices: string[] = [];
    const started: string[] = [];
    const session: PlanSessionState = {
      task: "无头yolo",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
    };
    await runPlanTurn(
      { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: false,
        ui: { notify: (m: string) => notices.push(m), select: async () => undefined, setStatus: () => {} },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("nope");
              return { runId: "x" };
            },
          }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(started.length, 0);
    assert.ok(notices.some((n) => /分发权限已开但无 UI/.test(n)), notices.join("|"));
  } finally {
    if (prev === undefined) delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
    else process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH = prev;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("R-MF1：yolo_legacy_true_cleared_on_upgrade_no_auto_dispatch", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-yolo-legacy-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const a = syncArtefactFromDispatchPlan(
        cwd,
        "旧yolo",
        { task: "旧yolo", tasks: [{ description: "一步" }], script: "plan", agentsNote: "", design: "d" },
        null,
      );
      // 手写 v1 + yolo:true（旧语义世代）
      const abs = join(cwd, todosRelativePath(a.planId));
      writeFileSync(
        abs,
        JSON.stringify(
          {
            v: 1,
            planId: a.planId,
            revAtSync: a.rev,
            items: [{ id: "t1", text: "一步", done: false, taskKey: "idx:0" }],
            currentIndex: 0,
            updatedAt: new Date().toISOString(),
            yolo: true,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      const meta = loadTodosWithMeta(cwd, a.planId);
      assert.equal(meta.clearedLegacyYolo, true);
      assert.equal(meta.state.cascade, false);
      assert.equal(meta.state.dispatchPerm, false);
      assert.equal(meta.state.v, 3);
      const disk = JSON.parse(readFileSync(abs, "utf8"));
      assert.equal(disk.cascade, false);
      assert.equal(disk.dispatchPerm, false);
      assert.equal("yolo" in disk, false);
      assert.equal(disk.v, 3);

      // 再写回 v1+true，验证 turn 路径也会迁移并 notify（不静默自动批）
      writeFileSync(
        abs,
        JSON.stringify(
          {
            v: 1,
            planId: a.planId,
            revAtSync: a.rev,
            items: [{ id: "t1", text: "一步", done: false, taskKey: "idx:0" }],
            currentIndex: 0,
            updatedAt: new Date().toISOString(),
            yolo: true,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const selects: number[] = [];
      const started: string[] = [];
      const notices: string[] = [];
      const session: PlanSessionState = {
        task: "旧yolo",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: a.planId,
        planPath: a.path,
        planRev: a.rev,
      };
      await runPlanTurn(
        { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
        {
          hasUI: true,
          ui: {
            notify: (m: string) => notices.push(m),
            select: async () => {
              selects.push(1);
              return undefined;
            },
            setStatus: () => {},
            editor: async () => "",
          },
        } as unknown as ExtensionContext,
        {
          pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
          session,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              startInBackground: () => {
                started.push("nope");
                return { runId: "x" };
              },
            }) as never,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as never,
          exitPlan: () => {},
          persistSession: () => {},
        },
      );
      assert.equal(selects.length, 1, "must still pop select after legacy clear");
      assert.equal(started.length, 0);
      assert.ok(notices.some((n) => n.includes(YOLO_LEGACY_CLEARED_NOTIFY) || /自动级联分发（原 YOLO）已升级/.test(n)));
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("R-MF2：无 UI /plan cascade on 可开；dispatch-perm on 无旗拒写，有旗写入 true", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-yolo-handler-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const a = syncArtefactFromDispatchPlan(
        cwd,
        "handler旗",
        { task: "handler旗", tasks: [{ description: "一步" }], script: "plan", agentsNote: "" },
        null,
      );
      const commands: Array<{ name: string; handler: (a: string, c: ExtensionCommandContext) => unknown }> = [];
      const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {};
      const notified: string[] = [];
      const pi = {
        getCommands: () => commands.map((c) => ({ name: c.name })),
        registerCommand: (name: string, spec: { handler: (a: string, c: ExtensionCommandContext) => unknown }) => {
          commands.push({ name, handler: spec.handler });
        },
        appendEntry: () => {},
        sendMessage: () => {},
        on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
          handlers[name] = fn;
        },
      } as unknown as ExtensionAPI;
      registerPlanMode(pi, {
        getCwd: () => cwd,
        getManager: () =>
          ({ getRun: () => undefined, listRuns: () => [], startInBackground: () => ({ runId: "x" }) }) as never,
        getStorage: () => ({ save: () => {} }) as never,
      });
      // restore session with planId bound
      const startCtx = {
        ui: {
          notify: (m: string) => notified.push(m),
          setStatus: () => {},
          theme: { fg: (_c: string, t: string) => t },
        },
        sessionManager: {
          getBranch: () => [
            {
              type: "custom",
              customType: "plan-session",
              data: {
                active: true,
                task: "handler旗",
                cascade: false,
                round: 0,
                allowPermission: false,
                clarified: true,
                planId: a.planId,
                planPath: a.path,
                planRev: a.rev,
              },
            },
          ],
        },
      } as unknown as ExtensionContext;
      await handlers.session_start?.({}, startCtx);
      for (let i = 0; i < 20 && !notified.some((m) => /已恢复规划模式/.test(m)); i++) {
        await new Promise((r) => setImmediate(r));
      }
      notified.length = 0;
      const planCmd = commands.find((c) => c.name === "plan")!;
      const ctx = {
        hasUI: false,
        ui: { notify: (m: string) => notified.push(m), setStatus: () => {} },
      } as unknown as ExtensionCommandContext;

      // cascade：无 UI 也可直接开（不含自动批）
      await planCmd.handler("cascade on", ctx);
      assert.equal(loadTodos(cwd, a.planId).cascade, true);
      assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);

      notified.length = 0;
      await planCmd.handler("dispatch-perm on", ctx);
      assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
      assert.ok(notifiesHasFlag(notified), notified.join("|"));

      notified.length = 0;
      await planCmd.handler(`dispatch-perm on ${YOLO_HEADLESS_FLAG}`, ctx);
      assert.equal(loadTodos(cwd, a.planId).cascade, true);
      assert.equal(loadTodos(cwd, a.planId).dispatchPerm, true);

      await planCmd.handler("cascade off", ctx);
      assert.equal(loadTodos(cwd, a.planId).cascade, false);
      assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

function notifiesHasFlag(notified: string[]): boolean {
  return notified.some((n) => n.includes(YOLO_HEADLESS_FLAG) || /须带/.test(n));
}

test("旧 session.cascade=true 不升级两闸；仍弹 select", async () => {
  const cwd = tmp();
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "cascade旧",
      { task: "cascade旧", tasks: [{ description: "一步" }], script: "plan", agentsNote: "" },
      null,
    );
    assert.equal(loadTodos(cwd, a.planId).cascade, false);
    assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
    const selects: number[] = [];
    const started: string[] = [];
    const session: PlanSessionState = {
      task: "cascade旧",
      cascade: true, // 内存旧标志；产品面忽略
      round: 1,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
    };
    await runPlanTurn(
      { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: true,
        ui: {
          select: async () => {
            selects.push(1);
            return undefined;
          },
          notify: () => {},
          setStatus: () => {},
          editor: async () => "",
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("nope");
              return { runId: "r" };
            },
          }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(selects.length, 1);
    assert.equal(started.length, 0);
    assert.equal(loadTodos(cwd, a.planId).cascade, false);
    assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("N1：自动分发 materialize 失败 → 有 UI 弹回 select", async () => {
  const cwd = tmp();
  const realMaterialize = __dispatchTestHooks.materializePlan;
  __dispatchTestHooks.materializePlan = (() => {
    throw new Error("boom-materialize");
  }) as typeof realMaterialize;
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "失败回落",
      { task: "失败回落", tasks: [{ description: "一步" }], script: "plan", agentsNote: "", design: "d" },
      null,
    );
    setYolo(cwd, a.planId, true);
    const selects: number[] = [];
    const notices: string[] = [];
    const session: PlanSessionState = {
      task: "失败回落",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
    };
    await runPlanTurn(
      { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: true,
        ui: {
          notify: (m: string) => notices.push(m),
          select: async () => {
            selects.push(1);
            return undefined;
          },
          setStatus: () => {},
          editor: async () => "",
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () => ({ getRun: () => undefined, listRuns: () => [], startInBackground: () => ({ runId: "x" }) }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(selects.length, 1, "must fall back to approve select");
    assert.ok(notices.some((n) => /自动分发失败/.test(n) || /计划落成失败/.test(n)), notices.join("|"));
  } finally {
    __dispatchTestHooks.materializePlan = realMaterialize;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF4：session.planPath 平铺 → sync/approve 显式失败 notify", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-flat-home-"));
  try {
    const syncNotices: string[] = [];
    const session: PlanSessionState = {
      task: "旧",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: "legacy",
      planPath: ".pi/plans/legacy.md",
      planRev: 1,
    };
    await runPlanTurn(
      { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: true,
        ui: {
          notify: (m: string) => syncNotices.push(m),
          select: async () => {
            throw new Error("select must not open on flat reject");
          },
          setStatus: () => {},
          editor: async () => "",
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({ getRun: () => undefined, listRuns: () => [], startInBackground: () => ({ runId: "x" }) }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.ok(
      syncNotices.some((m) => /同步失败（旧平铺路径）/.test(m) && /\.pi\/plans\/legacy\/plan\.md/.test(m)),
      syncNotices.join("|"),
    );

    await withFakeHomeAsync(home, async () => {
      const commands: Array<{ name: string; handler: (a: string, c: ExtensionCommandContext) => unknown }> = [];
      const handlers: Record<string, (event: unknown, ctx: ExtensionContext) => unknown> = {};
      const notified: string[] = [];
      const started: string[] = [];
      const pi = {
        getCommands: () => commands.map((c) => ({ name: c.name })),
        registerCommand: (name: string, spec: { handler: (a: string, c: ExtensionCommandContext) => unknown }) => {
          commands.push({ name, handler: spec.handler });
        },
        appendEntry: () => {},
        sendMessage: () => {},
        on: (name: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) => {
          handlers[name] = fn;
        },
      } as unknown as ExtensionAPI;
      registerPlanMode(pi, {
        getCwd: () => cwd,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("yes");
              return { runId: "nope" };
            },
          }) as never,
        getStorage: () => ({ save: () => {} }) as never,
      });
      const startCtx = {
        ui: {
          notify: (m: string) => notified.push(m),
          setStatus: () => {},
          theme: { fg: (_c: string, t: string) => t },
        },
        sessionManager: {
          getBranch: () => [
            {
              type: "custom",
              customType: "plan-session",
              data: {
                active: true,
                task: "旧平铺",
                cascade: false,
                round: 0,
                allowPermission: false,
                clarified: true,
                planId: "legacy",
                planPath: ".pi/plans/legacy.md",
                planRev: 1,
              },
            },
          ],
        },
      } as unknown as ExtensionContext;
      await handlers.session_start?.({}, startCtx);
      for (let i = 0; i < 20 && !notified.some((m) => /已恢复规划模式/.test(m)); i++) {
        await new Promise((r) => setImmediate(r));
      }
      assert.ok(notified.some((m) => /已恢复规划模式/.test(m)), notified.join("|"));
      notified.length = 0;
      const planCmd = commands.find((c) => c.name === "plan")!;
      const ctx = {
        ui: { notify: (m: string) => notified.push(m), setStatus: () => {} },
      } as unknown as ExtensionCommandContext;
      await planCmd.handler("approve", ctx);
      assert.ok(
        notified.some((m) => /批准失败（旧平铺路径）/.test(m) && /\.pi\/plans\/legacy\/plan\.md/.test(m)),
        notified.join("|"),
      );
      assert.equal(started.length, 0);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("AC7：v2_yolo_true_migrates_both_gates_true", () => {
  const cwd = tmp();
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "v2yolo",
      { task: "v2yolo", tasks: [{ description: "一步" }], script: "plan", agentsNote: "" },
      null,
    );
    const abs = join(cwd, todosRelativePath(a.planId));
    writeFileSync(
      abs,
      JSON.stringify(
        {
          v: 2,
          planId: a.planId,
          revAtSync: a.rev,
          items: [{ id: "t1", text: "一步", done: false, taskKey: "idx:0" }],
          currentIndex: 0,
          updatedAt: new Date().toISOString(),
          yolo: true,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const meta = loadTodosWithMeta(cwd, a.planId);
    assert.equal(meta.migratedYoloToGates, true);
    assert.equal(meta.state.cascade, true);
    assert.equal(meta.state.dispatchPerm, true);
    assert.equal(meta.state.v, 3);
    const disk = JSON.parse(readFileSync(abs, "utf8"));
    assert.equal(disk.cascade, true);
    assert.equal(disk.dispatchPerm, true);
    assert.equal("yolo" in disk, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC10：孤立 dispatchPerm=true → 读后 false", () => {
  const cwd = tmp();
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "孤立",
      { task: "孤立", tasks: [{ description: "一步" }], script: "plan", agentsNote: "" },
      null,
    );
    const abs = join(cwd, todosRelativePath(a.planId));
    writeFileSync(
      abs,
      JSON.stringify(
        {
          v: 3,
          planId: a.planId,
          revAtSync: a.rev,
          items: [{ id: "t1", text: "一步", done: false, taskKey: "idx:0" }],
          currentIndex: 0,
          updatedAt: new Date().toISOString(),
          cascade: false,
          dispatchPerm: true,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const state = loadTodos(cwd, a.planId);
    assert.equal(state.cascade, false);
    assert.equal(state.dispatchPerm, false);
    assert.equal(canAutoDispatch(true, state.cascade, state.dispatchPerm), false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC11：setCascade(false) 同一 save 清 dispatchPerm", () => {
  const cwd = tmp();
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "清闸",
      { task: "清闸", tasks: [{ description: "一步" }], script: "plan", agentsNote: "" },
      null,
    );
    setGates(cwd, a.planId, { cascade: true, dispatchPerm: true });
    setCascade(cwd, a.planId, false);
    const state = loadTodos(cwd, a.planId);
    assert.equal(state.cascade, false);
    assert.equal(state.dispatchPerm, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("AC8：批准分发 alone 永不写闸", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-approve-alone-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const artefact = syncArtefactFromDispatchPlan(
        cwd,
        "alone",
        { task: "alone", tasks: [{ description: "a", label: "A" }], script: "plan", agentsNote: "" },
        null,
      );
      const session: PlanSessionState = {
        task: "alone",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: artefact.planId,
        planPath: artefact.path,
        planRev: artefact.rev,
      };
      let started = 0;
      await runExplicitApproveFlow(
        {
          ui: {
            notify: () => {},
            select: async () => approveLabelFor(artefact),
            confirm: async () => {
              throw new Error("confirm must not run for plain approve");
            },
            editor: async () => undefined,
          } as any,
          hasUI: true,
        },
        session,
        artefact,
        {
          pi: { sendMessage: () => {} } as any,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              resume: async () => false,
              startInBackground: () => {
                started += 1;
                return { runId: "r1" };
              },
            }) as any,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as any,
          persistSession: () => {},
        },
      );
      assert.equal(started, 1);
      assert.equal(loadTodos(cwd, artefact.planId).cascade, false);
      assert.equal(loadTodos(cwd, artefact.planId).dispatchPerm, false);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("AC2：仅开级联 → 不自动批；批准分发（级联已开）无开启确认", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-cascade-only-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const artefact = syncArtefactFromDispatchPlan(
        cwd,
        "cascadeonly",
        {
          task: "cascadeonly",
          tasks: [{ description: "a", label: "A" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      setGates(cwd, artefact.planId, { cascade: true, dispatchPerm: false });
      assert.equal(canAutoDispatch(true, true, false), false);

      const opts = approveSelectOptions(artefact, { cascade: true, dispatchPerm: false });
      assert.ok(opts[0]?.includes("级联已开"), opts.join("|"));
      assert.ok(opts.includes(DISPATCH_ENABLE_AUTO));

      const session: PlanSessionState = {
        task: "cascadeonly",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: artefact.planId,
        planPath: artefact.path,
        planRev: artefact.rev,
      };
      let started = 0;
      let confirmed = 0;
      let seen: string[] | undefined;
      await runExplicitApproveFlow(
        {
          ui: {
            notify: () => {},
            select: async (_p: string, options: string[]) => {
              seen = options;
              const approve = options.find((o) => o.startsWith("批准分发") && o.includes("级联已开"));
              assert.ok(approve, options.join("|"));
              return approve!;
            },
            confirm: async () => {
              confirmed += 1;
              return true;
            },
            editor: async () => undefined,
          } as any,
          hasUI: true,
        },
        session,
        artefact,
        {
          pi: { sendMessage: () => {} } as any,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              resume: async () => false,
              startInBackground: () => {
                started += 1;
                return { runId: "r-cascade" };
              },
            }) as any,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as any,
          persistSession: () => {},
        },
      );
      assert.ok(seen);
      assert.equal(confirmed, 0);
      assert.equal(started, 1);
      assert.equal(loadTodos(cwd, artefact.planId).cascade, true);
      assert.equal(loadTodos(cwd, artefact.planId).dispatchPerm, false);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("AC12：auto_dispatch_hasUI_undefined_without_headless_no_start", async () => {
  const cwd = tmp();
  const prev = process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "缺省UI",
      { task: "缺省UI", tasks: [{ description: "一步" }], script: "plan", agentsNote: "", design: "d" },
      null,
    );
    setGates(cwd, a.planId, { cascade: true, dispatchPerm: true });
    assert.equal(canAutoDispatch(undefined, true, true, "stay"), false);
    const started: string[] = [];
    const session: PlanSessionState = {
      task: "缺省UI",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
    };
    await runPlanTurn(
      { messages: [assistantText("Design: d\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: undefined as unknown as boolean,
        ui: {
          notify: () => {},
          select: async () => {
            throw new Error("select must not open when hasUI undefined");
          },
          setStatus: () => {},
          editor: async () => "",
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("nope");
              return { runId: "x" };
            },
          }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(started.length, 0);
  } finally {
    if (prev === undefined) delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
    else process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH = prev;
    rmSync(cwd, { recursive: true, force: true });
  }
});


test("AC6：COMPLETE/exit 后两闸均为 false", async () => {
  const cwd = tmp();
  const prevHeadless = process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  try {
    const a = syncArtefactFromDispatchPlan(
      cwd,
      "完成关闸",
      { task: "完成关闸", tasks: [{ description: "一步" }], script: "plan", agentsNote: "", design: "d" },
      null,
    );
    setGates(cwd, a.planId, { cascade: true, dispatchPerm: true });
    assert.equal(loadTodos(cwd, a.planId).cascade, true);
    assert.equal(loadTodos(cwd, a.planId).dispatchPerm, true);

    const exits: string[] = [];
    const session: PlanSessionState = {
      task: "完成关闸",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: a.planId,
      planPath: a.path,
      planRev: a.rev,
    };
    await runPlanTurn(
      { messages: [assistantText("[PLAN COMPLETE]")] } as never,
      {
        hasUI: true,
        ui: { select: async () => undefined, notify: () => {}, setStatus: () => {}, editor: async () => "" },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () => ({ getRun: () => undefined, listRuns: () => [] }) as never,
        getCwd: () => cwd,
        getStorage: () => undefined,
        exitPlan: (_ctx, msg) => {
          exits.push(msg);
        },
        persistSession: () => {},
      },
    );
    assert.equal(exits.length, 1);
    assert.match(exits[0]!, /规划阶段结束/);
    assert.equal(loadTodos(cwd, a.planId).cascade, false);
    assert.equal(loadTodos(cwd, a.planId).dispatchPerm, false);
    assert.equal(process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH, prevHeadless);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("runExplicitApproveFlow：hasUI 真值非 true 不弹 select", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-hasui-truthy-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const art = syncArtefactFromDispatchPlan(
        cwd,
        "真值UI",
        {
          task: "真值UI",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      const session: PlanSessionState = {
        task: "真值UI",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: art.planId,
        planPath: art.path,
        planRev: art.rev,
      };
      const selects: number[] = [];
      const editors: number[] = [];
      const started: string[] = [];
      await runExplicitApproveFlow(
        {
          hasUI: 1 as unknown as boolean,
          ui: {
            select: async () => {
              selects.push(1);
              return undefined;
            },
            editor: async () => {
              editors.push(1);
              return "";
            },
            notify: () => {},
            setStatus: () => {},
          },
        } as unknown as ExtensionContext,
        session,
        art,
        {
          pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
          getManager: () =>
            ({
              getRun: () => undefined,
              listRuns: () => [],
              startInBackground: () => {
                started.push("yes");
                return { runId: "truthy-ui-run" };
              },
            }) as never,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as never,
          persistSession: () => {},
        },
      );
      assert.equal(selects.length, 0, "truthy non-true hasUI must not open select");
      assert.equal(editors.length, 0);
      assert.equal(started.length, 1, "no-UI path still dispatches current rev");
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
