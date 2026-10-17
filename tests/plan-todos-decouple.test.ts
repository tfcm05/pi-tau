/** 待办解耦 + 子目录硬切 — 设计 v1.1.1 §9 AC（MF1–MF4）。 */
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
import { classifyDispatchChoice, runExplicitApproveFlow, runPlanTurn } from "../src/plan/session/turn.js";
import { __dispatchTestHooks } from "../src/plan/session/dispatch.js";
import { registerPlanMode } from "../src/plan/session/register.js";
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
import type { PlanSessionState } from "../src/plan/session/persist.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";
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


test("MF2：workflow-result + yolo → 0× materializePlan / startInBackground（spy）", async () => {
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
      cascade: true,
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
            throw new Error("approve select must not run on workflow-result yolo path");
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
    assert.ok(notifies.some((n) => /yolo：已推进/.test(n)), notifies.join("|"));
    assert.notEqual(loadTodos(cwd, a.planId).currentIndex, beforeIdx);
    assert.equal(session.activeRunId, undefined);
  } finally {
    __dispatchTestHooks.materializePlan = realMaterialize;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF4：session.planPath 平铺 → sync/approve 显式失败 notify", async () => {
  const cwd = tmp();
  const home = mkdtempSync(join(tmpdir(), "plan-flat-home-"));
  try {
    // sync 路径：runPlanTurn 遇平铺 planPath → 同步失败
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

    // approve 路径：恢复含平铺 planPath 的会话后 /plan approve → 批准失败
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
      // session_start 内 void restoreFromSession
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
