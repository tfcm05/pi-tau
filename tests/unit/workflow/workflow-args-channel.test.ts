/**
 * saved workflow 的 `args` 通道：调用方传的 JSON 真的到达脚本里的全局 `args`。
 *
 * `args` 是脚本与调用方之间**唯一**的参数通道，读错键不会报错，只会静默变成
 * `undefined` —— 这类错只能靠端到端跑一遍才发现。这里同时覆盖后台与前台两条
 * 路径，因为它们在 handler 里是两段代码（`startInBackground` vs `runSync`）。
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { createWorkflowTool } from "../../../src/workflow/commands/tools/workflow.js";
import { createWorkflowStorage } from "../../../src/workflow/infra/persistence/saved.js";
import { newTestManager } from "../../helpers/manager.js";

/** 脚本把整个 args 原样吐回来，便于逐字比对。 */
const SCRIPT = `export const meta = { name: 'args_probe', description: 'args probe' }
await agent('noop')
return args
`;

function invoke(
  tool: ReturnType<typeof createWorkflowTool>,
  params: Record<string, unknown>,
): Promise<{ content: { text: string }[]; details: unknown }> {
  const execute = tool.execute as unknown as (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: { text: string }[]; details: unknown }>;
  return execute("call-1", params, undefined, undefined, { hasUI: false });
}

/** 轮询到运行进入终态；后台路径不返回 promise，只能这样等。 */
async function waitSettled(
  manager: ReturnType<typeof newTestManager>["manager"],
  runId: string,
): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const status = manager.getRun(runId)?.status;
    if (status && status !== "running" && status !== "pending") return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run ${runId} 未在 2s 内进入终态`);
}

function setup(prefix: string) {
  const { manager, dir } = newTestManager({ agent: { async run() { return "ok"; } }, prefix });
  const storage = createWorkflowStorage(dir);
  storage.save({ name: "args_probe", script: SCRIPT, description: "args probe" }, "project");
  const tool = createWorkflowTool({ manager, cwd: dir, storage });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { manager, tool, cleanup };
}

test("后台运行：saved workflow 收到调用方给的 args", async () => {
  const { manager, tool, cleanup } = setup("args-bg-");
  try {
    const result = await invoke(tool, {
      name: "args_probe",
      args: { scope: "auth", limit: 3 },
    });
    const runId = /Run ID:\s*(\S+)/.exec(result.content.map((c) => c.text).join("\n"))?.[1];
    assert.ok(runId, `结果里应带 runId：${result.content.map((c) => c.text).join("\n")}`);

    assert.ok(manager.getRun(runId), "运行应已在管理器里");
    await waitSettled(manager, runId);
    assert.deepEqual(manager.getRun(runId)?.result?.result, { scope: "auth", limit: 3 });
  } finally {
    await cleanup();
  }
});

test("前台运行：同一条 args 通道不被同步路径吞掉", async () => {
  const { manager, tool, cleanup } = setup("args-sync-");
  try {
    await invoke(tool, { name: "args_probe", args: { scope: "billing" }, background: false });
    const run = manager.listRuns()[0];
    assert.ok(run, "应产生一条运行记录");
    assert.deepEqual(manager.getRun(run.runId)?.result?.result, { scope: "billing" });
  } finally {
    await cleanup();
  }
});

test("没有 args 时脚本里是 undefined，而不是被塞成空对象", async () => {
  const { manager, tool, cleanup } = setup("args-none-");
  try {
    await invoke(tool, { name: "args_probe", background: false });
    const run = manager.listRuns()[0];
    assert.ok(run);
    assert.equal(manager.getRun(run.runId)?.result?.result, undefined);
  } finally {
    await cleanup();
  }
});
