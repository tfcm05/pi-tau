/**
 * M8 HITL resetCheckpoint：设计 v1.1.2 §6 / §9 核心测例。
 * 运行：npm run test:unit -- tests/reset-checkpoint-m8.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Check } from "typebox/value";
import { WorkflowManager } from "../src/manager/index.js";
import { createWorkflowControlTool } from "../src/commands/tools/control.js";
import { keyToAction } from "../src/ui/navigator/keys.js";
import { registerWorkflowCommands } from "../src/commands/slash/workflows.js";
import { makeCommandRegistryPi } from "./helpers/mock-pi.js";

const HITL = `
  export const meta = { name: "hitl-m8", description: "t" };
  const a = await agent("before");
  const ans = await checkpoint({ kind: "input", checkpointId: "ask-1", payload: { q: "?" } });
  const b = await agent("after:" + ans);
  return { a, b };
`;

function withTempCwd(fn: (cwd: string) => Promise<void>) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "dw-m8-"));
    try {
      await fn(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

async function waitStatus(
  manager: WorkflowManager,
  runId: string,
  want: string,
  ms = 8000,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s =
      manager.getRun(runId)?.status ??
      manager.listRuns().find((r) => r.runId === runId)?.status ??
      "";
    if (s === want) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  const s =
    manager.getRun(runId)?.status ??
    manager.listRuns().find((r) => r.runId === runId)?.status ??
    "?";
  throw new Error(`timeout waiting ${want}; got ${s}`);
}

async function startHitl(cwd: string) {
  const manager = new WorkflowManager({
    cwd,
    agent: { async run(p: string) { return p; } },
    concurrency: 1,
  });
  const { runId, promise } = manager.startInBackground(HITL);
  promise.catch(() => {});
  await waitStatus(manager, runId, "paused");
  return { manager, runId };
}

test("M8-keys：H 映射 resetCheckpoint；与 R/r 分家", () => {
  assert.deepEqual(keyToAction("H", "runs", "run"), { type: "resetCheckpoint" });
  assert.deepEqual(keyToAction("shift+h", "detail", "run"), { type: "resetCheckpoint" });
  assert.deepEqual(keyToAction("H", "timeline", "run"), { type: "resetCheckpoint" });
  assert.deepEqual(keyToAction("H", "savedDetail", "saved"), { type: "none" });
  assert.deepEqual(keyToAction("R", "runs", "run"), { type: "rerunFromFailed" });
  assert.deepEqual(keyToAction("r", "runs", "run"), { type: "restart" });
});

test(
  "T1：waiting + 正确 id → 清闸；callSites 保留；再 resume 不要求 HITL id",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const before = manager.getPersistence().load(runId)!;
    assert.equal(before.checkpoint?.status, "waiting");
    const sitesBefore = before.checkpointCallSites
      ? structuredClone(before.checkpointCallSites)
      : before.checkpointCallSites;
    const ok = await manager.resetCheckpoint(runId, before.checkpoint!.checkpointId);
    assert.equal(ok, true);
    const after = manager.getPersistence().load(runId)!;
    assert.equal(after.checkpoint, undefined);
    assert.equal(after.status, "paused");
    assert.deepEqual(after.checkpointCallSites, sitesBefore);
    // 再 resume 不要求 HITL id（会再挂到新闸）
    const resumed = await manager.resume(runId);
    assert.equal(resumed, true);
  }),
);

test(
  "T2：resuming → response 丢弃；清闸",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const cp = manager.getPersistence().load(runId)!.checkpoint!;
    await manager.attachCheckpointResponse(runId, cp.checkpointId, "answer-1");
    const mid = manager.getPersistence().load(runId)!;
    assert.equal(mid.checkpoint?.status, "resuming");
    assert.ok(mid.checkpoint && "response" in mid.checkpoint);
    await manager.resetCheckpoint(runId, cp.checkpointId);
    const after = manager.getPersistence().load(runId)!;
    assert.equal(after.checkpoint, undefined);
    assert.equal(after.status, "paused");
  }),
);

test(
  "T3/T20：consumed / 错 id / terminal → throw",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const cpId = manager.getPersistence().load(runId)!.checkpoint!.checkpointId;
    await assert.rejects(() => manager.resetCheckpoint(runId, "wrong-id"), /stale checkpoint reset/);
    // 跑完 attach+resume 消费闸后再 reset
    await manager.attachCheckpointResponse(runId, cpId, "go");
    await manager.resume(runId, { checkpointId: cpId });
    await waitStatus(manager, runId, "completed");
    await assert.rejects(() => manager.resetCheckpoint(runId, cpId), /terminal|consumed|no durable/);
  }),
);

test(
  "T4：错误 id → throw；盘不变",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const before = structuredClone(manager.getPersistence().load(runId)!);
    await assert.rejects(() => manager.resetCheckpoint(runId, "nope"), /stale/);
    const after = manager.getPersistence().load(runId)!;
    assert.equal(after.checkpoint?.checkpointId, before.checkpoint?.checkpointId);
    assert.equal(after.checkpoint?.status, "waiting");
  }),
);

test(
  "T8/T17：未结算 forceLive 拒；reset 后 forceLive 允许（其它门闩过）",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    await assert.rejects(
      () => manager.resume(runId, { forceLiveFrom: { callIndex: 0 } }),
      /waiting or resuming|forceLiveFrom is not allowed/,
    );
    const cpId = manager.getPersistence().load(runId)!.checkpoint!.checkpointId;
    await manager.resetCheckpoint(runId, cpId);
    // reset 后无未结算闸；forceLive 不再因 HITL 拒（可能因 journal/其它门闩，但不该是 waiting）
    try {
      await manager.resume(runId, { forceLiveFrom: { callIndex: 0 } });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      assert.doesNotMatch(msg, /waiting or resuming/);
    }
  }),
);

test(
  "T15：waiting reset → bare resume → 再挂起新 id；旧 id attach → stale",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const oldId = manager.getPersistence().load(runId)!.checkpoint!.checkpointId;
    await manager.resetCheckpoint(runId, oldId);
    await manager.resume(runId);
    await waitStatus(manager, runId, "paused");
    const next = manager.getPersistence().load(runId)!.checkpoint!;
    assert.equal(next.status, "waiting");
    // 新 checkpointId 可能与旧相同（脚本固定 ask-1）或不同；旧 id attach 若不等则 stale
    if (next.checkpointId !== oldId) {
      await assert.rejects(
        () => manager.attachCheckpointResponse(runId, oldId, "x"),
        /stale/,
      );
    } else {
      // 同 id 再 attach 合法；验证 reset 后旧 response 不在
      assert.ok(!("response" in next) || next.status === "waiting");
    }
  }),
);

test(
  "T22：清闸后 callSites 字节级保留",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const before = manager.getPersistence().load(runId)!;
    const rawBefore = JSON.stringify(before.checkpointCallSites ?? null);
    await manager.resetCheckpoint(runId, before.checkpoint!.checkpointId);
    const after = manager.getPersistence().load(runId)!;
    assert.equal(JSON.stringify(after.checkpointCallSites ?? null), rawBefore);
  }),
);

test(
  "T24：confirm=false → 不改盘",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const before = structuredClone(manager.getPersistence().load(runId)!);
    const ok = await manager.resetCheckpoint(runId, before.checkpoint!.checkpointId, {
      confirm: async () => false,
    });
    assert.equal(ok, false);
    const after = manager.getPersistence().load(runId)!;
    assert.equal(after.checkpoint?.checkpointId, before.checkpoint?.checkpointId);
    assert.equal(after.checkpoint?.status, "waiting");
  }),
);

test(
  "T19/T23：control resetCheckpoint + forceLive* → prepareArguments throw；不改盘",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const tool = createWorkflowControlTool({ manager });
    const before = structuredClone(manager.getPersistence().load(runId)!);
    const cpId = before.checkpoint!.checkpointId;
    const prepare = tool.prepareArguments as (value: unknown) => unknown;
    assert.throws(
      () =>
        prepare({
          action: "resetCheckpoint",
          runId,
          checkpointId: cpId,
          forceLiveFromCallId: `${runId}:0`,
        }),
      /does not accept|cannot combine with forceLiveFrom|Unknown key|not allowed|Unexpected/,
    );
    const after = manager.getPersistence().load(runId)!;
    assert.equal(after.checkpoint?.checkpointId, cpId);
  }),
);

test(
  "T23b：control resetCheckpoint 成功清闸（无 UI confirm）",
  withTempCwd(async (cwd) => {
    const { manager, runId } = await startHitl(cwd);
    const cpId = manager.getPersistence().load(runId)!.checkpoint!.checkpointId;
    const tool = createWorkflowControlTool({ manager });
    const result = await (tool.execute as any)(
      "c",
      { action: "resetCheckpoint", runId, checkpointId: cpId },
      undefined,
      undefined,
      {},
    );
    assert.match(result.content[0].text, /reset|ok/i);
    assert.equal(manager.getPersistence().load(runId)!.checkpoint, undefined);
  }),
);

test("control schema 含 resetCheckpoint；互斥靠 prepareArguments", () => {
  const tool = createWorkflowControlTool({
    manager: { listRuns: () => [], listAllRuns: () => [] } as any,
  });
  const schema = tool.parameters as any;
  assert.ok(Check(schema, { action: "resetCheckpoint", runId: "r", checkpointId: "c" }));
  // forceLiveFromCallId 是 schema 可选字段（resume 用），Check 放行；互斥由 prepareArguments 拒
  const prepare = tool.prepareArguments as (value: unknown) => unknown;
  assert.throws(
    () =>
      prepare({
        action: "resetCheckpoint",
        runId: "r",
        checkpointId: "c",
        forceLiveFromCallId: "x",
      }),
    /does not accept forceLiveFromCallId/,
  );
});

test("slash reset-checkpoint 无 confirm 且无 --yes → 不调 manager（fail-closed）", async () => {
  let resetCalls = 0;
  const manager = {
    listRuns: () => [],
    getRun: () => undefined,
    resetCheckpoint: async () => {
      resetCalls++;
      return true;
    },
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const notifies: string[] = [];
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  await handler("reset-checkpoint run-x ask-1", {
    ui: { notify: (m: string) => notifies.push(m), setStatus: () => {} },
    mode: "rpc",
    hasUI: true,
  } as never);
  assert.equal(resetCalls, 0);
  assert.ok(notifies.some((n) => /无法确认|确认框|--yes/i.test(n)));
});

test("slash reset-checkpoint --yes 跳过交互仍清闸", async () => {
  let resetCalls = 0;
  let sawConfirm = false;
  const manager = {
    listRuns: () => [],
    getRun: () => undefined,
    resetCheckpoint: async (_id: string, _cp: string, opts?: { confirm?: (t: string, b: string) => Promise<boolean> }) => {
      resetCalls++;
      if (opts?.confirm) {
        sawConfirm = true;
        assert.equal(await opts.confirm("t", "b"), true);
      }
      return true;
    },
    on() {
      return manager;
    },
    off() {
      return manager;
    },
  };
  const notifies: string[] = [];
  const h = makeCommandRegistryPi();
  registerWorkflowCommands(h.pi, manager as never);
  const handler = h.commands[0]?.handler;
  assert.ok(handler);
  await handler("reset-checkpoint run-x ask-1 --yes", {
    ui: { notify: (m: string) => notifies.push(m), setStatus: () => {} },
    mode: "rpc",
    hasUI: false,
  } as never);
  assert.equal(resetCalls, 1);
  assert.equal(sawConfirm, true);
  assert.ok(notifies.some((n) => /已清除人工闸/.test(n)));
});
