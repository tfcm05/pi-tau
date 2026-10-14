/**
 * 工作流文本标题跟 run.status 走，失败/中止不得写成「已完成」。
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { registerWorkflowCommands } from "../src/commands/slash/workflows.js";
import { createWorkflowSnapshot, recomputeWorkflowSnapshot } from "../src/infra/runtime/snapshot.js";
import { renderWorkflowText, type WorkflowTextStatus } from "../src/ui/display/render.js";
import { makeCommandRegistryPi } from "./helpers/mock-pi.js";

const HEADERS: Record<WorkflowTextStatus, string> = {
  pending: "工作流等待中",
  running: "工作流运行中",
  paused: "工作流已暂停",
  completed: "工作流已完成",
  failed: "工作流失败",
  aborted: "工作流已中止",
};

function snapshot() {
  return recomputeWorkflowSnapshot({
    ...createWorkflowSnapshot({ name: "audit", description: "d", phases: [{ title: "Scan" }] }),
    agents: [{ id: 1, label: "scan files", status: "done", prompt: "x" }],
  });
}

describe("renderWorkflowText headers", () => {
  it("keeps boolean completed/running labels", () => {
    const snap = snapshot();
    assert.match(renderWorkflowText(snap, true), /^工作流已完成\n/);
    assert.match(renderWorkflowText(snap, false), /^工作流运行中\n/);
  });

  it("renders an explicit run status in the header", () => {
    const snap = snapshot();
    for (const status of ["completed", "failed", "aborted", "paused"] as const) {
      const text = renderWorkflowText(snap, status);
      assert.match(text, new RegExp(`^${HEADERS[status]}\\n`));
      assert.doesNotMatch(text, /工作流运行中/);
    }
  });
});

describe("/workflows status labels retained live snapshots", () => {
  for (const status of ["completed", "failed", "aborted", "paused"] as const) {
    it(`labels a retained live snapshot as ${status}`, async () => {
      const snap = snapshot();
      const manager = {
        getRun: () => ({ runId: "run-7", status, snapshot: snap }),
        getSnapshot: () => snap,
        listRuns: () => [],
        on() {
          return manager;
        },
        off() {
          return manager;
        },
      };
      const h = makeCommandRegistryPi();
      registerWorkflowCommands(h.pi, manager as never);
      const handler = h.commands[0]?.handler;
      assert.ok(handler);
      await handler("status run-7", { ui: { notify: () => {}, setStatus: () => {} }, mode: "rpc" } as never);
      assert.match(h.sent[0]?.content ?? "", new RegExp(`^${HEADERS[status]}\\n`));
      assert.doesNotMatch(h.sent[0]?.content ?? "", /工作流运行中/);
    });
  }
});

describe("/workflows watch prints the final status", () => {
  for (const [status, event] of [
    ["completed", "complete"],
    ["failed", "error"],
    ["aborted", "stopped"],
    ["paused", "paused"],
  ] as const) {
    it(`prints ${status} after ${event}`, async () => {
      const snap = snapshot();
      const manager = new EventEmitter() as EventEmitter & {
        getRun: (id: string) => { runId: string; status: string; snapshot: ReturnType<typeof snapshot> } | undefined;
        getSnapshot: () => null;
        listRuns: () => [];
      };
      let currentStatus: string = "running";
      manager.getRun = (id: string) =>
        id === "run-watch" ? { runId: "run-watch", status: currentStatus, snapshot: snap } : undefined;
      manager.getSnapshot = () => null;
      manager.listRuns = () => [];

      const h = makeCommandRegistryPi();
      registerWorkflowCommands(h.pi, manager as never);
      const handler = h.commands[0]?.handler;
      assert.ok(handler);
      await handler("watch run-watch", { ui: { notify: () => {}, setStatus: () => {} }, mode: "rpc" } as never);
      currentStatus = status;
      manager.emit(event, { runId: "run-watch" });
      assert.match(h.sent[0]?.content ?? "", new RegExp(`^${HEADERS[status]}\\n`));
    });
  }
});
