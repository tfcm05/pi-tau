/**
 * agent({ hostGate }) 宿主命令门 + run-level costBudget 软预算。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowError, WorkflowErrorCode } from "../src/infra/runtime/errors.js";
import { runWorkflow } from "../src/workflow/index.js";
import { hashAgentCall } from "../src/workflow/value.js";
import { normalizeHostGate, runHostGateCommand } from "../src/workflow/host-gate.js";
import type { AgentRunOptionsLike } from "./helpers/agent-opts.js";

function stubAgent(result: unknown = "ok") {
  return {
    async run(_prompt: string, _opts?: AgentRunOptionsLike) {
      return result;
    },
  };
}

test("normalizeHostGate：省略 / 非空 / 空白拒", () => {
  assert.equal(normalizeHostGate(undefined), undefined);
  assert.equal(normalizeHostGate("  npm test  "), "npm test");
  assert.throws(() => normalizeHostGate(""), /non-empty/);
  assert.throws(() => normalizeHostGate("   "), /non-empty/);
  assert.throws(() => normalizeHostGate(1 as unknown), /string/);
});

test("runHostGateCommand：成功退出 0", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  const out = await runHostGateCommand({ command: "echo hello-gate", cwd });
  assert.equal(out.ok, true);
  if (out.ok) assert.match(out.stdout, /hello-gate/);
});

test("runHostGateCommand：非零退出", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  const out = await runHostGateCommand({ command: "exit 7", cwd });
  assert.equal(out.ok, false);
  if (!out.ok) assert.equal(out.status, 7);
});

test("hostGate 成功：agent 结果返回", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  const script = `
    export const meta = { name: "hg-ok", description: "ok" };
    return await agent("go", { hostGate: "exit 0", label: "a" });
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent("payload"),
    cwd,
    persistLogs: false,
  });
  assert.equal(result.result, "payload");
});

test("hostGate 非零：HOST_GATE_FAILED，不可恢复，不重试", async () => {
  let ran = 0;
  const agent = {
    async run() {
      ran++;
      return "should-not-survive";
    },
  };
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  const script = `
    export const meta = { name: "hg-fail", description: "fail" };
    return await agent("go", { hostGate: "exit 3", label: "a", retries: 2 });
  `;
  await assert.rejects(
    () => runWorkflow(script, { agent, cwd, persistLogs: false }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.HOST_GATE_FAILED &&
      err.recoverable === false &&
      /exited 3/.test(err.message),
  );
  assert.equal(ran, 1, "hostGate failure must not retry the agent");
});

test("hostGate 空串：准备阶段 SCRIPT_VALIDATION_ERROR，不调 runner", async () => {
  let ran = 0;
  const agent = {
    async run() {
      ran++;
      return "x";
    },
  };
  const script = `
    export const meta = { name: "hg-empty", description: "fail" };
    return await agent("go", { hostGate: "  " });
  `;
  await assert.rejects(
    () => runWorkflow(script, { agent, cwd: process.cwd(), persistLogs: false }),
    (err: unknown) =>
      err instanceof WorkflowError && err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
  );
  assert.equal(ran, 0);
});

test("hostGate cwd：使用显式 agent cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "dw-hostgate-cwd-"));
  const agentDir = join(root, "agent-cwd");
  mkdirSync(agentDir);
  const marker = join(agentDir, "marker.txt");
  // 在 agent cwd 写文件；命令检查该文件存在
  writeFileSync(marker, "yes");
  const script = `
    export const meta = { name: "hg-cwd", description: "ok" };
    return await agent("go", {
      hostGate: "test -f marker.txt",
      cwd: ${JSON.stringify(agentDir)},
      label: "a",
    });
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent("ok"),
    cwd: root,
    persistLogs: false,
  });
  assert.equal(result.result, "ok");
});

test("hostGate 进入 call 身份哈希", () => {
  const a = hashAgentCall("p", undefined, undefined, {}, null, undefined);
  const b = hashAgentCall("p", undefined, undefined, { hostGate: "npm test" }, null, undefined);
  const c = hashAgentCall("p", undefined, undefined, { hostGate: "npm test" }, null, undefined);
  assert.notEqual(a, b);
  assert.equal(b, c);
});

test("journal 回放命中：不重跑 hostGate", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-replay-"));
  const counter = join(cwd, "gate-count.txt");
  writeFileSync(counter, "0");
  // 纯 shell 递增，避免 node -e 嵌套引号在 /bin/sh -c 里炸开
  const gateCmd = `cnt=$(cat gate-count.txt); echo $((cnt+1)) > gate-count.txt`;
  const script = `
    export const meta = { name: "hg-replay", description: "ok" };
    return await agent("go", { hostGate: ${JSON.stringify(gateCmd)}, label: "a" });
  `;
  const journal = new Map<string, { index: number; runId: string; hash: string; result: unknown }>();
  const runId = "hostgate-replay-run";
  const first = await runWorkflow(script, {
    agent: stubAgent("live"),
    cwd,
    persistLogs: false,
    runId,
    onAgentJournal: (entry) => {
      const id = entry.runId ?? runId;
      journal.set(`${id}:${entry.index}`, {
        index: entry.index,
        runId: id,
        hash: entry.hash,
        result: entry.result,
      });
    },
  });
  assert.equal(first.result, "live");
  const { readFileSync } = await import("node:fs");
  assert.equal(Number(readFileSync(counter, "utf8")), 1);
  assert.ok(journal.size >= 1, "expected journal entry");

  const second = await runWorkflow(script, {
    agent: {
      async run() {
        throw new Error("runner must not run on journal hit");
      },
    },
    cwd,
    persistLogs: false,
    runId,
    resumeJournal: journal,
  });
  assert.equal(second.result, "live");
  assert.equal(Number(readFileSync(counter, "utf8")), 1, "hostGate must not re-run on journal replay");
});

test("costBudget 耗尽：COST_BUDGET_EXHAUSTED，第二呼不通", async () => {
  let ran = 0;
  const agent = {
    async run(_p: string, opts?: AgentRunOptionsLike) {
      ran++;
      opts?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 10, cost: 1.5 });
      return `r${ran}`;
    },
  };
  const script = `
    export const meta = { name: "cost-cap", description: "ok" };
    const a = await agent("one", { label: "a" });
    const b = await agent("two", { label: "b" });
    return [a, b];
  `;
  await assert.rejects(
    () =>
      runWorkflow(script, {
        agent,
        cwd: process.cwd(),
        persistLogs: false,
        costBudget: 1.0,
      }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.COST_BUDGET_EXHAUSTED &&
      err.recoverable === false,
  );
  assert.equal(ran, 1, "second agent must not start after cost budget exhausted");
});

test("costBudget 未设：不限成本", async () => {
  const agent = {
    async run(_p: string, opts?: AgentRunOptionsLike) {
      opts?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 10, cost: 99 });
      return "ok";
    },
  };
  const script = `
    export const meta = { name: "cost-free", description: "ok" };
    return await agent("one", { label: "a" });
  `;
  const result = await runWorkflow(script, {
    agent,
    cwd: process.cwd(),
    persistLogs: false,
  });
  assert.equal(result.result, "ok");
});
