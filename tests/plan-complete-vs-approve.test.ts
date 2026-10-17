/**
 * 编写与批准分发分阶段：有 Tasks 不退出（可弹批准框）；模式外 /plan approve id@rev 可恢复。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parsePlanRefId, syncArtefactFromDispatchPlan } from "../src/plan/artefact/index.js";
import { registerPlanMode } from "../src/plan/session/register.js";
import {
  runPlanTurn,
  shouldExitOnPlanComplete,
  shouldExitOnWorkflowComplete,
  detectPlanModeExit,
  formatArtefactReadyNotify,
  DISPATCH_STAY,
  DISPATCH_CASCADE,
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
            assert.ok(options.some((o) => o.startsWith("批准分发")), options.join("|"));
            assert.ok(options.includes(DISPATCH_STAY), "stay option for multi-round");
            return DISPATCH_STAY;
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
        return DISPATCH_STAY;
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

test("formatArtefactReadyNotify is headless backup hint", () => {
  const msg = formatArtefactReadyNotify({
    planId: "demo",
    rev: 2,
    path: ".pi/plans/demo.md",
  } as never);
  assert.match(msg, /产物已就绪 demo@2/);
  assert.match(msg, /备份命令/);
  assert.match(msg, /\/plan approve/);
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
      ui: { select: async () => DISPATCH_STAY, notify: () => {}, setStatus: () => {} },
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
      ui: { select: async () => DISPATCH_STAY, notify: () => {}, setStatus: () => {} },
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

test("DISPATCH_CASCADE label mentions results return", () => {
  assert.match(DISPATCH_CASCADE, /结果回传/);
  assert.match(DISPATCH_CASCADE, /自动批准/);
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
