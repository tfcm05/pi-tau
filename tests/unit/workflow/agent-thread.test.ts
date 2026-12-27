/**
 * 命名 thread：同名调用串行、不能与 worktree 隔离同用、永不进 journal。
 *
 * 为什么需要它：这三条是 thread 的全部语义，而 `tests/` 里原本一处 `thread:` 都没有 ——
 * 说话最少的选项，最可能是没人跑过的路径。
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";
import { waitStatus } from "../../helpers/run.js";
import { withTempCwd } from "../../helpers/temp.js";

/** 一个只回显 prompt 的 agent 桩：thread 语义由编排层与宿主层各自校验，不依赖模型。 */
function echoAgent(): { run(prompt: string): Promise<string> } {
  return { async run(prompt: string) { return `done:${prompt}`; } };
}

async function runToEnd(
  script: string,
  agent = echoAgent(),
): Promise<{ status: string; error: string | undefined; manager: WorkflowManager; runId: string }> {
  let manager: WorkflowManager | undefined;
  let runId = "";
  await withFakeHomeAsync(mkdtempSync(join(tmpdir(), "pdw-thread-home-")), async () => {
    // withTempCwd 返回的是 test 包装（thunk），不是 Promise —— 拿它当 async 函数 await
    // 会静默跳过整个函数体，用例变成空过。
    await withTempCwd(async (cwd) => {
      manager = new WorkflowManager({ cwd, agent });
      manager.on("error", () => {});
      const started = manager.startInBackground(script, undefined);
      runId = started.runId;
      started.promise.catch(() => {});
      await waitStatus(manager, runId, (status) => status === "completed" || status === "failed");
    })();
  });
  const run = manager!.getRun(runId)!;
  return { status: run.status, error: run.error?.message, manager: manager!, runId };
}

test("同名 thread 真正重叠时被拒绝，而不是排队", async () => {
  // 必须让第一次调用在第二次派发时仍在跑，否则守卫根本不会触发（见下方「延迟决定结果」用例）。
  const slow = { async run(prompt: string) { await new Promise((r) => setTimeout(r, 80)); return `done:${prompt}`; } };
  const result = await runToEnd(`export const meta = { name: 'thread_race', description: 'race' }
const both = await parallel([
  () => agent('a', { thread: 't', label: 'A' }),
  () => agent('b', { thread: 't', label: 'B' }),
])
return both`, slow);

  assert.equal(result.status, "failed");
  // 语义是「必须串行」，实现是拒绝而不是隐式排队：排队会把顺序交给调度器，而脚本作者才是
  // 唯一知道先后的人。
  assert.match(String(result.error), /same-thread calls must be sequential/);
});

test("thread 不能与 worktree 隔离同用", async () => {
  const result = await runToEnd(`export const meta = { name: 'thread_wt', description: 'wt' }
return await agent('a', { thread: 't', isolation: 'worktree' })`);

  assert.equal(result.status, "failed");
  assert.match(String(result.error), /thread "t" cannot use worktree isolation/);
});

test("空白 thread 名被拒绝（trim 后为空）", async () => {
  const result = await runToEnd(`export const meta = { name: 'thread_blank', description: 'blank' }
return await agent('a', { thread: '   ' })`);

  assert.equal(result.status, "failed");
  assert.match(String(result.error), /thread must be a non-empty string/);
});

test("thread 调用永不进 journal，之后的普通调用也失去重放保证", async () => {
  const result = await runToEnd(`export const meta = { name: 'thread_journal', description: 'journal' }
const a = await agent('a', { label: 'A' })
const b = await agent('b', { thread: 't', label: 'B' })
const c = await agent('c', { label: 'C' })
return { a, b, c }`);

  assert.equal(result.status, "completed");

  const entries = result.manager.getPersistence().readJournal(result.runId) ?? [];
  const indices = entries.map((entry) => entry.index).sort((left, right) => left - right);

  // 只有 thread 那一步不入账；它前后的普通调用照常记账。
  // 屏障影响的是「重放时能不能信任前缀」，不是记账本身：重建历史时缺了第二步，
  // 后续就无法单靠 journal 恢复，只能实时重跑。
  assert.deepEqual(indices, [0, 2], `journal 实际: ${JSON.stringify(indices)}`);
});
