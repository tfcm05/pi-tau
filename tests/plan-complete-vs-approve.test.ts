/**
 * [PLAN COMPLETE] 与批准分发分阶段：有 Tasks 不退出；模式外 /plan approve id@rev 可恢复。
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
  DISPATCH_STAY,
} from "../src/plan/session/turn.js";
import type { PlanSessionState } from "../src/plan/session/persist.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";


test("parsePlanRefId accepts Unicode planId from slugify", () => {
  const ref = parsePlanRefId("模式外批准-e1ecc0@1");
  assert.deepEqual(ref, { planId: "模式外批准-e1ecc0", rev: 1 });
  assert.equal(parsePlanRefId("demo@3")?.planId, "demo");
  assert.equal(parsePlanRefId("bad@x"), undefined);
});

test("shouldExitOnPlanComplete: marker alone true; with other text still matches exclusive line", () => {
  assert.equal(shouldExitOnPlanComplete("[PLAN COMPLETE]"), true);
  assert.equal(shouldExitOnPlanComplete("done\n[PLAN COMPLETE]\n"), true);
  assert.equal(shouldExitOnPlanComplete("not complete"), false);
  assert.equal(shouldExitOnPlanComplete("[PLAN COMPLETE] trailing"), false);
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
            return DISPATCH_STAY;
          },
          notify: () => {},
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
    assert.deepEqual(exits, [], "must not exit while Tasks are pending approve");
    assert.equal(selects.length, 1, "approve UI should show");
    assert.ok(session.planId, "artefact bound");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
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
  assert.match(exits[0]!, /规划完成/);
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
