/**
 * 运行级 `pauseAll` / `resumeAll`：语义必须与 agent 级 `pauseAgent` / `resumeAgent` 一致。
 *
 * 关键区分见 `src/workflow/manager/manager.ts` 的 `detach()` / `pauseAll()` 注释及 `docs/i18n/glossary.md`：
 *  - `pauseAll()` 是「原地暂停」：不碰运行的中止信号，run 仍 `running`，脚本停在安全点；
 *  - `detach()` 是「丢弃执行体」：中止整个执行、等在途调用收尾，run 变 `detached`，
 *    此后只有 `reattach()` 能继续（按 journal 重放）。
 * 这两者曾共用同一个 `p`/`r`，于是「恢复」看起来像「重跑」。本文件把这条边界钉死。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEventListeners } from "node:events";
import test from "node:test";
import { pauseAgentCall, resumeAgentCall, waitWhilePaused } from "../../../src/workflow/dispatch/agent-control.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";
import { assertAccepted } from "../../helpers/manager-fixtures.js";
import { hangUntilAborted, waitStatus } from "../../helpers/run.js";

const SCRIPT = `export const meta = { name: 'pause_all_demo', description: 'one hanging agent' }
const a = await agent('a', { label: 'a' })
return { a }`;

test("pauseAll 原地暂停：run 仍是 running、agent 行变 paused、执行体没被丢弃", async () => {
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-pause-home-")), async () => {
    await withTempCwd(async (cwd) => {
      let attempts = 0;
      const agent = {
        async run(_prompt: string, options?: { signal?: AbortSignal }) {
          attempts += 1;
          if (attempts === 1) return hangUntilAborted(options ?? {});
          return "resumed-result";
        },
      };
      const manager = new WorkflowManager({ cwd, agent });
      manager.on("error", () => {});

      const { runId, promise } = manager.startInBackground(SCRIPT, undefined);
      promise.catch(() => {});
      await waitStatus(manager, runId, "running");
      for (let i = 0; i < 200 && !manager.getRun(runId)?.snapshot.agents.some((a) => a.status === "running"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const parked = manager.control("pause", runId);
      assert.equal(parked.kind, "accepted");
      assert.equal(parked.value.affectedCalls, 1);

      // 原地暂停不是 detach：运行状态与持久化状态都必须保持 running。
      assert.equal(manager.getRun(runId)?.status, "running", "pauseAll 后运行仍应处于 running");
      assert.equal(manager.getPersistence().load(runId)?.status, "running");
      assert.equal(manager.getRun(runId)?.snapshot.agents[0]?.status, "paused", "被暂停的 agent 行应显示 paused");

      // 原地恢复：不重建执行体、不重放脚本。
      const resumed = manager.control("resume", runId);
      assert.equal(resumed.kind, "accepted");
      assert.equal(resumed.value.affectedCalls, 1);
      await assert.rejects(promise, { code: "RECOVERY_CONFIRMATION_REQUIRED" });
      assert.equal(attempts, 1, "waking the execution body does not authorize a second Agent dispatch");
      assert.equal(manager.getPersistence().readJournal(runId)?.length ?? 0, 0);
      assert.deepEqual(manager.control("pause", runId), { kind: "rejected", reason: "NOT_LOCAL" });
      assert.deepEqual(manager.control("resume", runId), { kind: "rejected", reason: "NOT_LOCAL" });
    });
  });
});

test("detach 与 reattach 是另一套：detach 把运行标成 detached，pause 不再适用", async () => {
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-detach-home-")), async () => {
    await withTempCwd(async (cwd) => {
      const agent = {
        async run(_prompt: string, options?: { signal?: AbortSignal }) {
          return hangUntilAborted(options ?? {});
        },
      };
      const manager = new WorkflowManager({ cwd, agent });
      manager.on("error", () => {});

      const { runId, promise } = manager.startInBackground(SCRIPT, undefined);
      promise.catch(() => {});
      await waitStatus(manager, runId, "running");
      await new Promise((resolve) => setTimeout(resolve, 20));

      assertAccepted(manager.control("detach", runId), "detach 路径仍可用",
        { action: "detach", runId, state: "detached" });
      assert.equal(manager.getPersistence().load(runId)?.status, "detached");
      // detach 之后进程内已没有可唤醒的调用，继续只能走 reattach（journal 重放）。
      assert.deepEqual(manager.control("resume", runId), { kind: "rejected", reason: "NOT_LOCAL" });

      // 收尾：让执行体落成终态，否则挂起的 promise 会让测试进程退出不了。
      assert.equal(manager.control("stop", runId).kind, "rejected"); // the earlier stop already took effect
      // detach 会以 WORKFLOW_INTERRUPTED 结束当前执行体。
      await promise.catch(() => {});
    });
  });
});

test("未知运行与没有暂停项时返回可区分的值", async () => {
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-pause-none-")), async () => {
    await withTempCwd(async (cwd) => {
      const manager = new WorkflowManager({ cwd, agent: { async run() { return "ok"; } } });
      manager.on("error", () => {});
      assert.deepEqual(manager.control("pause", "does-not-exist"), { kind: "rejected", reason: "NOT_FOUND" });
      assert.deepEqual(manager.control("resume", "does-not-exist"), { kind: "rejected", reason: "NOT_FOUND" });
    });
  });
});

test("原地恢复不把已有子会话或重试额度当成重新派发许可", async () => {
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-pause-retry-home-")), async () => {
    await withTempCwd(async (cwd) => {
      const attempts: Array<{ n: number; forked: string | undefined }> = [];
      const agent = {
        async run(_prompt: string, options?: { signal?: AbortSignal; sessionFork?: { sessionFile?: string }; onSessionCreated?: (s: { sessionId: string; sessionFile: string }) => void }) {
          const n = attempts.length + 1;
          attempts.push({ n, forked: options?.sessionFork?.sessionFile });
          options?.onSessionCreated?.({ sessionId: `s-${n}`, sessionFile: `/tmp/pdw-s-${n}.json` });
          if (n === 1) return hangUntilAborted(options ?? {});
          // 恢复后的那一次以普通错误失败：它必须从被暂停的会话续接。
          if (n === 2) throw Object.assign(new Error("provider down"), { status: 503 });
          return "ok";
        },
      };
      const manager = new WorkflowManager({ cwd, agent });
      manager.on("error", () => {});

      const script = `export const meta = { name: 'pause_retry_demo', description: 'x' }
await agent('a', { label: 'A', retries: 3 })
return 'done'`;
      const { runId, promise } = manager.startInBackground(script, undefined);
      promise.catch(() => {});
      await waitStatus(manager, runId, "running");
      for (let i = 0; i < 200 && !manager.getRun(runId)?.snapshot.agents.some((a) => a.status === "running"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(manager.control("pause", runId).kind, "accepted");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(manager.control("resume", runId).kind, "accepted");
      await assert.rejects(promise, { code: "RECOVERY_CONFIRMATION_REQUIRED" });
      assert.deepEqual(attempts, [{ n: 1, forked: undefined }]);
    });
  });
});

test("暂停等待被唤醒后不残留 abort 监听器", async () => {
  const shared = {} as never;
  const controller = new AbortController();
  const callId = "run:0";
  assert.equal(pauseAgentCall(shared, callId), true);
  const waiter = waitWhilePaused(shared, callId, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(getEventListeners(controller.signal, "abort").length, 1, "等待期间挂一个监听器");
  assert.equal(resumeAgentCall(shared, callId), true);
  await waiter;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "唤醒后必须摘掉，否则每次暂停都留一个");
});

/** 临时工作目录：运行/持久化都落在假 home 与临时 cwd 里。 */
async function withTempCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = mkdtempSync(join(tmpdir(), "pdw-pause-cwd-"));
  try {
    return await fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
