/**
 * 编写与批准分发分阶段 + 自动级联分发/续轮默认 + MF1–MF4。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { approveLabelFor, parsePlanRefId, syncArtefactFromDispatchPlan } from "../src/plan/artefact/index.js";
import { registerPlanMode } from "../src/plan/session/register.js";
import {
  runPlanTurn,
  shouldExitOnPlanComplete,
  shouldExitOnWorkflowComplete,
  detectPlanModeExit,
  formatArtefactReadyNotify,
  DISPATCH_STAY,
  DISPATCH_AUTO_CASCADE,
  DISPATCH_ENABLE_CASCADE,
  DISPATCH_ENABLE_CASCADE_AND_AUTO,
  DISPATCH_ENABLE_AUTO,
  DISPATCH_REVISE,
  runExplicitApproveFlow,
} from "../src/plan/session/turn.js";
import type { PlanSessionState } from "../src/plan/session/persist.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";


test("parsePlanRefId accepts Unicode planId from slugify", () => {
  const ref = parsePlanRefId("模式外批准-e1ecc0@1");
  assert.deepEqual(ref, { planId: "模式外批准-e1ecc0", rev: 1 });
  assert.equal(parsePlanRefId("demo@3")?.planId, "demo");
  assert.equal(parsePlanRefId("bad@x"), undefined);
});

test("shouldExitOnPlanComplete / WorkflowComplete: exclusive line only", () => {
  assert.equal(shouldExitOnPlanComplete("[PLAN COMPLETE]"), true);
  assert.equal(shouldExitOnPlanComplete("done\n[PLAN COMPLETE]\n"), true);
  assert.equal(shouldExitOnPlanComplete("not complete"), false);
  assert.equal(shouldExitOnPlanComplete("[PLAN COMPLETE] trailing"), false);
  assert.equal(shouldExitOnWorkflowComplete("[WORKFLOW COMPLETE]"), true);
  assert.equal(shouldExitOnWorkflowComplete("[PLAN COMPLETE]"), false);
  assert.equal(detectPlanModeExit("[WORKFLOW COMPLETE]"), "workflow");
  assert.equal(detectPlanModeExit("[PLAN COMPLETE]"), "plan");
  assert.equal(detectPlanModeExit("Tasks:\n1. x"), null);
});

function assistantText(text: string) {
  return { role: "assistant", content: [{ type: "text", text }] };
}

test("runPlanTurn: Tasks + [PLAN COMPLETE] stays in plan and offers approve UI", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-complete-tasks-"));
  const exits: string[] = [];
  const selects: string[] = [];
  const session: PlanSessionState = {
    task: "修 bug",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  try {
    const text = `Design: 简\n\nTasks:\n1. 写测试\n\nScript: plan\n\n[PLAN COMPLETE]`;
    await runPlanTurn(
      { messages: [assistantText(text)] } as never,
      {
        hasUI: true,
        ui: {
          select: async (prompt: string, options: string[]) => {
            selects.push(prompt);
            assert.match(options[0]!, /^批准分发 /);
            assert.deepEqual(options.slice(1), [DISPATCH_ENABLE_CASCADE, DISPATCH_REVISE]);
            assert.ok(!options.includes(DISPATCH_STAY), options.join("|"));
            assert.doesNotMatch(prompt, /待办：/);
            assert.doesNotMatch(prompt, /自动级联/);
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
            startInBackground: () => ({ runId: "r1" }),
          }) as never,
        getCwd: () => cwd,
        getStorage: () => undefined,
        exitPlan: (_ctx, msg) => {
          exits.push(msg);
        },
        persistSession: () => {},
      },
    );
    assert.deepEqual(exits, [], "must not exit while Tasks pending / user stayed");
    assert.equal(selects.length, 1, "approve UI should show after Tasks");
    assert.ok(session.planId, "artefact bound");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("runPlanTurn: each Tasks sync pops approve UI again after stay", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-repop-"));
  const selects: number[] = [];
  const session: PlanSessionState = {
    task: "迭代改",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  const ctx = {
    hasUI: true,
    ui: {
      select: async (_p: string, options: string[]) => {
        selects.push(1);
        assert.ok(options.some((o) => o.startsWith("批准分发")));
        return undefined;
      },
      notify: () => {},
      setStatus: () => {},
      editor: async () => "",
    },
  } as unknown as ExtensionContext;
  const deps = {
    pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
    session,
    getManager: () =>
      ({ getRun: () => undefined, listRuns: () => [], startInBackground: () => ({ runId: "r" }) }) as never,
    getCwd: () => cwd,
    getStorage: () => undefined,
    exitPlan: () => {},
    persistSession: () => {},
  };
  try {
    await runPlanTurn(
      { messages: [assistantText("Design: 简\n\nTasks:\n1. 写测试\n\nScript: plan")] } as never,
      ctx,
      deps,
    );
    await runPlanTurn(
      { messages: [assistantText("Design: 简\n\nTasks:\n1. 写测试\n2. 修实现\n\nScript: plan")] } as never,
      ctx,
      deps,
    );
    assert.equal(selects.length, 2, "each artefact sync must pop approve UI");
    assert.ok((session.planRev ?? 0) >= 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("runExplicitApproveFlow: hasUI shows approve select", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-explicit-approve-"));
  const selects: string[] = [];
  const started: string[] = [];
  try {
    const art = syncArtefactFromDispatchPlan(
      cwd,
      "显式批准",
      {
        task: "显式批准",
        tasks: [{ description: "一步" }],
        script: "plan",
        agentsNote: "",
        design: "d",
      },
      null,
    );
    const session: PlanSessionState = {
      task: "显式批准",
      cascade: false,
      round: 0,
      allowPermission: false,
      clarified: true,
      planId: art.planId,
      planPath: art.path,
      planRev: art.rev,
    };
    await runExplicitApproveFlow(
      {
        hasUI: true,
        ui: {
          select: async (_p: string, options: string[]) => {
            selects.push("shown");
            assert.ok(options.some((o) => o.startsWith("批准分发")), options.join("|"));
            return options.find((o) => o.startsWith("批准分发"))!;
          },
          notify: () => {},
          setStatus: () => {},
          editor: async () => "",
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
              return { runId: "r-approve" };
            },
          }) as never,
        getCwd: () => cwd,
        getStorage: () =>
          ({
            save: () => {},
          }) as never,
        persistSession: () => {},
      },
    );
    assert.equal(selects.length, 1);
    assert.equal(started.length, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("formatArtefactReadyNotify is headless approve hint", () => {
  const base = formatArtefactReadyNotify({
    planId: "demo",
    rev: 2,
    path: ".pi/plans/demo/plan.md",
  } as never);
  assert.match(base, /产物已就绪 demo@2/);
  assert.match(base, /无 UI 或规划模式外/);
  assert.doesNotMatch(base, /备份：/);
  assert.match(base, /\/plan approve/);
  assert.doesNotMatch(base, /要自动批准/);

  const headless = formatArtefactReadyNotify(
    {
      planId: "demo",
      rev: 2,
      path: ".pi/plans/demo/plan.md",
    } as never,
    { headless: true },
  );
  assert.match(headless, /无 UI 默认不分发/);
  assert.match(headless, /要自动批准，请设/);
});

test("runPlanTurn: [PLAN COMPLETE] alone exits plan mode", async () => {
  const exits: string[] = [];
  const session: PlanSessionState = {
    task: "修 bug",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  await runPlanTurn(
    { messages: [assistantText("[PLAN COMPLETE]")] } as never,
    {
      hasUI: true,
      ui: { select: async () => undefined, notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext,
    {
      pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
      session,
      getManager: () => ({ getRun: () => undefined, listRuns: () => [] }) as never,
      getCwd: () => "/tmp",
      getStorage: () => undefined,
      exitPlan: (_ctx, msg) => {
        exits.push(msg);
      },
      persistSession: () => {},
    },
  );
  assert.equal(exits.length, 1);
  assert.match(exits[0]!, /规划阶段结束/);
});

test("runPlanTurn: [WORKFLOW COMPLETE] alone exits with workflow message", async () => {
  const exits: string[] = [];
  const session: PlanSessionState = {
    task: "修 bug",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  await runPlanTurn(
    { messages: [assistantText("[WORKFLOW COMPLETE]")] } as never,
    {
      hasUI: true,
      ui: { select: async () => undefined, notify: () => {}, setStatus: () => {} },
    } as unknown as ExtensionContext,
    {
      pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
      session,
      getManager: () => ({ getRun: () => undefined, listRuns: () => [] }) as never,
      getCwd: () => "/tmp",
      getStorage: () => undefined,
      exitPlan: (_ctx, msg) => {
        exits.push(msg);
      },
      persistSession: () => {},
    },
  );
  assert.equal(exits.length, 1);
  assert.match(exits[0]!, /工作流目标已完成/);
});

test("/plan approve id@rev outside plan mode still dispatches", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-approve-out-"));
  const home = mkdtempSync(join(tmpdir(), "plan-approve-home-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const art = syncArtefactFromDispatchPlan(
        cwd,
        "模式外批准",
        {
          task: "模式外批准",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );

      const commands: Array<{
        name: string;
        handler: (args: string, ctx: ExtensionCommandContext) => unknown;
      }> = [];
      const started: string[] = [];
      const saved: string[] = [];
      const notified: string[] = [];

      const pi = {
        getCommands: () => commands.map((c) => ({ name: c.name })),
        registerCommand: (name: string, spec: { handler: (a: string, c: ExtensionCommandContext) => unknown }) => {
          commands.push({ name, handler: spec.handler });
        },
        appendEntry: () => {},
        sendMessage: () => {},
        on: () => {},
      } as unknown as ExtensionAPI;

      registerPlanMode(pi, {
        getCwd: () => cwd,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: (_s: unknown, _a: unknown) => {
              started.push("yes");
              return { runId: "run-out" };
            },
          }) as never,
        getStorage: () =>
          ({
            save: (w: { name: string }) => {
              saved.push(w.name);
            },
          }) as never,
      });

      const planCmd = commands.find((c) => c.name === "plan");
      assert.ok(planCmd);
      const ctx = {
        ui: {
          notify: (m: string) => notified.push(m),
          setStatus: () => {},
        },
      } as unknown as ExtensionCommandContext;

      // 无 session、无 ref → 仍警告
      await planCmd!.handler("approve", ctx);
      assert.ok(notified.some((m) => /不在规划模式/.test(m)));
      assert.equal(started.length, 0);

      notified.length = 0;
      await planCmd!.handler(`approve ${art.planId}@${art.rev}`, ctx);
      assert.equal(started.length, 1, `dispatch should start; notified=${notified.join(" | ")}`);
      assert.ok(saved.some((n) => n.startsWith("plan--")));
      assert.ok(notified.some((m) => /已批准/.test(m)));
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("default re-prompt: cascade field ignored; still pops approve UI (no silent)", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-cascade-a-"));
  const selects: number[] = [];
  const started: string[] = [];
  const session: PlanSessionState = {
    task: "级联测",
    cascade: true,
    round: 1,
    allowPermission: false,
    clarified: true,
  };
  try {
    await runPlanTurn(
      { messages: [assistantText("Design: 简\n\nTasks:\n1. 下一步\n\nScript: plan")] } as never,
      {
        hasUI: true,
        ui: {
          select: async (_p: string, options: string[]) => {
            selects.push(1);
            assert.ok(options.some((o) => o.startsWith("批准分发")));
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
    assert.equal(selects.length, 1, "must re-prompt UI");
    assert.equal(started.length, 0, "stay must not dispatch");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("approve select has cascade only (no combined), no 核对待办/留在规划; 批准分发 dispatches", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-slim-approve-"));
  const home = mkdtempSync(join(tmpdir(), "plan-slim-home-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const art = syncArtefactFromDispatchPlan(
        cwd,
        "瘦身批准",
        {
          task: "瘦身批准",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      const session: PlanSessionState = {
        task: "瘦身批准",
        cascade: false,
        round: 0,
        allowPermission: false,
        clarified: true,
        planId: art.planId,
        planPath: art.path,
        planRev: art.rev,
      };
      const started: string[] = [];
      const notices: string[] = [];
      await runExplicitApproveFlow(
        {
          hasUI: true,
          ui: {
            select: async (prompt: string, options: string[]) => {
              assert.deepEqual(options, [
                approveLabelFor(art),
                DISPATCH_ENABLE_CASCADE,
                DISPATCH_REVISE,
              ]);
              assert.ok(!options.includes(DISPATCH_ENABLE_CASCADE_AND_AUTO), options.join("|"));
              assert.ok(!options.includes(DISPATCH_STAY), options.join("|"));
              assert.doesNotMatch(prompt, /待办：/);
              assert.doesNotMatch(prompt, /自动级联/);
              const approve = options.find((o) => o.startsWith("批准分发"));
              assert.ok(approve);
              return approve!;
            },
            notify: (m: string) => notices.push(m),
            setStatus: () => {},
            editor: async () => "",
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
                return { runId: "r-ok" };
              },
            }) as never,
          getCwd: () => cwd,
          getStorage: () => ({ save: () => {} }) as never,
          persistSession: () => {},
        },
      );
      assert.equal(started.length, 1, notices.join(" | "));
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("MF2: sync failure with COMPLETE stays in plan (no exit)", async () => {
  const exits: string[] = [];
  const session: PlanSessionState = {
    task: "sync失败",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  // Force sync failure via unwritable cwd path trick: use a file as cwd
  const bog = mkdtempSync(join(tmpdir(), "plan-sync-fail-"));
  const fileAsCwd = join(bog, "not-a-dir");
  writeFileSync(fileAsCwd, "x");
  try {
    await runPlanTurn(
      {
        messages: [
          assistantText("Design: 简\n\nTasks:\n1. 写测试\n\nScript: plan\n\n[PLAN COMPLETE]"),
        ],
      } as never,
      {
        hasUI: true,
        ui: {
          select: async () => undefined,
          notify: () => {},
          setStatus: () => {},
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () => ({ getRun: () => undefined, listRuns: () => [] }) as never,
        getCwd: () => fileAsCwd,
        getStorage: () => undefined,
        exitPlan: (_c, msg) => {
          exits.push(msg);
        },
        persistSession: () => {},
      },
    );
    assert.deepEqual(exits, [], "sync fail must not exit on COMPLETE");
  } finally {
    rmSync(bog, { recursive: true, force: true });
  }
});

test("MF3: active run blocks further approve UI dispatch path", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-active-run-"));
  const notices: string[] = [];
  const selects: number[] = [];
  const session: PlanSessionState = {
    task: "挡批",
    cascade: false,
    round: 0,
    allowPermission: false,
    clarified: true,
    activeRunId: "run-busy",
  };
  try {
    await runPlanTurn(
      { messages: [assistantText("Design: 简\n\nTasks:\n1. 下一步\n\nScript: plan")] } as never,
      {
        hasUI: true,
        ui: {
          select: async () => {
            selects.push(1);
            return undefined;
          },
          notify: (m: string) => notices.push(m),
          setStatus: () => {},
        },
      } as unknown as ExtensionContext,
      {
        pi: { sendMessage: () => {} } as unknown as ExtensionAPI,
        session,
        getManager: () =>
          ({
            getRun: (id: string) => (id === "run-busy" ? { status: "running" } : undefined),
            listRuns: () => [{ runId: "run-busy", status: "running" }],
          }) as never,
        getCwd: () => cwd,
        getStorage: () => undefined,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(selects.length, 0, "must not open approve while active run");
    assert.ok(notices.some((m) => /仍在进行/.test(m)), notices.join("|"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("MF4: out-of-mode approve without id@rev rejected", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-mf4-noref-"));
  const home = mkdtempSync(join(tmpdir(), "plan-mf4-home-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const commands: Array<{ name: string; handler: (a: string, c: ExtensionCommandContext) => unknown }> = [];
      const notified: string[] = [];
      const started: string[] = [];
      const pi = {
        getCommands: () => commands.map((c) => ({ name: c.name })),
        registerCommand: (name: string, spec: { handler: (a: string, c: ExtensionCommandContext) => unknown }) => {
          commands.push({ name, handler: spec.handler });
        },
        appendEntry: () => {
          started.push("persist");
        },
        sendMessage: () => {},
        on: () => {},
      } as unknown as ExtensionAPI;
      registerPlanMode(pi, {
        getCwd: () => cwd,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("dispatch");
              return { runId: "x" };
            },
          }) as never,
        getStorage: () => ({ save: () => {} }) as never,
      });
      const planCmd = commands.find((c) => c.name === "plan")!;
      const ctx = {
        ui: { notify: (m: string) => notified.push(m), setStatus: () => {} },
      } as unknown as ExtensionCommandContext;
      await planCmd.handler("approve", ctx);
      assert.ok(notified.some((m) => /不在规划模式/.test(m) && /id@rev/.test(m)));
      assert.ok(!started.includes("dispatch"));
      assert.ok(!started.includes("persist"));
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("MF4: out-of-mode wrong rev rejected; correct id@rev dispatches without persist", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-mf4-rev-"));
  const home = mkdtempSync(join(tmpdir(), "plan-mf4-rev-home-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const art = syncArtefactFromDispatchPlan(
        cwd,
        "错rev",
        {
          task: "错rev",
          tasks: [{ description: "一步" }],
          script: "plan",
          agentsNote: "",
          design: "d",
        },
        null,
      );
      const commands: Array<{ name: string; handler: (a: string, c: ExtensionCommandContext) => unknown }> = [];
      const notified: string[] = [];
      const started: string[] = [];
      const persisted: string[] = [];
      const pi = {
        getCommands: () => commands.map((c) => ({ name: c.name })),
        registerCommand: (name: string, spec: { handler: (a: string, c: ExtensionCommandContext) => unknown }) => {
          commands.push({ name, handler: spec.handler });
        },
        appendEntry: () => {
          persisted.push("plan-session");
        },
        sendMessage: () => {},
        on: () => {},
      } as unknown as ExtensionAPI;
      registerPlanMode(pi, {
        getCwd: () => cwd,
        getManager: () =>
          ({
            getRun: () => undefined,
            listRuns: () => [],
            startInBackground: () => {
              started.push("yes");
              return { runId: "out" };
            },
          }) as never,
        getStorage: () => ({ save: () => {} }) as never,
      });
      const planCmd = commands.find((c) => c.name === "plan")!;
      const ctx = {
        hasUI: false,
        ui: { notify: (m: string) => notified.push(m), setStatus: () => {} },
      } as unknown as ExtensionCommandContext;

      await planCmd.handler(`approve ${art.planId}@999`, ctx);
      assert.ok(notified.some((m) => /不是你指定的/.test(m)));
      assert.equal(started.length, 0);

      notified.length = 0;
      await planCmd.handler(`approve ${art.planId}@${art.rev}`, ctx);
      assert.equal(started.length, 1, notified.join(" | "));
      assert.equal(persisted.length, 0, "out-of-mode must not persist plan-session");
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("legacy cascade + headless without env: no silent auto-approve", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "plan-cascade-headless-"));
  const notices: string[] = [];
  const started: string[] = [];
  const session: PlanSessionState = {
    task: "无头级联",
    cascade: true,
    round: 0,
    allowPermission: false,
    clarified: true,
  };
  const prev = process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
  try {
    await runPlanTurn(
      { messages: [assistantText("Design: 简\n\nTasks:\n1. 一步\n\nScript: plan")] } as never,
      {
        hasUI: false,
        ui: {
          select: async () => undefined,
          notify: (m: string) => notices.push(m),
          setStatus: () => {},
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
              started.push("x");
              return { runId: "r" };
            },
          }) as never,
        getCwd: () => cwd,
        getStorage: () => ({ save: () => {} }) as never,
        exitPlan: () => {},
        persistSession: () => {},
      },
    );
    assert.equal(started.length, 0);
    assert.ok(
      notices.some((m) => /无 UI 默认不分发/.test(m) || (/不会静默批准/.test(m) && /\/plan approve/.test(m))),
      notices.join("|"),
    );
  } finally {
    if (prev === undefined) delete process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH;
    else process.env.PI_PLAN_HEADLESS_AUTO_DISPATCH = prev;
    rmSync(cwd, { recursive: true, force: true });
  }
});
