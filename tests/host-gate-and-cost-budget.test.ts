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
import {
  formatHostGateFailure,
  HOST_GATE_MAX_OUTPUT_BYTES,
  hostGateIdentity,
  normalizeHostGate,
  runHostGateCommand,
} from "../src/workflow/host-gate.js";
import type { AgentRunOptionsLike } from "./helpers/agent-opts.js";

function stubAgent(result: unknown = "ok") {
  return {
    async run(_prompt: string, _opts?: AgentRunOptionsLike) {
      return result;
    },
  };
}

test("normalizeHostGate：省略 / 字符串 / 对象 / 空白拒", () => {
  assert.equal(normalizeHostGate(undefined), undefined);
  assert.deepEqual(normalizeHostGate("  npm test  "), { command: "npm test" });
  assert.deepEqual(normalizeHostGate({ command: " npm test ", timeoutMs: 1500.9 }), {
    command: "npm test",
    timeoutMs: 1500,
  });
  assert.throws(() => normalizeHostGate(""), /non-empty/);
  assert.throws(() => normalizeHostGate("   "), /non-empty/);
  assert.throws(() => normalizeHostGate({ command: "  " }), /non-empty/);
  assert.throws(() => normalizeHostGate(1 as unknown), /string command or/);
  assert.throws(() => normalizeHostGate({ command: "x", timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => normalizeHostGate({ command: "x", extra: 1 } as unknown), /unknown field/);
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

test("runHostGateCommand：stdout > 8KiB 且 exit 0 → ok（maxBuffer 不误杀）", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  // 9 KiB > 旧 clip/maxBuffer 共用的 8 KiB；须成功而非 ERR_CHILD_PROCESS_STDIO_MAXBUFFER
  const out = await runHostGateCommand({
    command: "node -e \"process.stdout.write('x'.repeat(9 * 1024))\"",
    cwd,
  });
  assert.equal(out.ok, true, "verbose but successful hostGate must not fail on maxBuffer");
  if (out.ok) {
    // 返回值仍按 8KiB clip；成功路径不要求保留全文
    assert.ok(out.stdout.length <= HOST_GATE_MAX_OUTPUT_BYTES + 1);
    assert.match(out.stdout, /^x+/);
  }
});

test("runHostGateCommand：超时 → timedOut", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-"));
  const out = await runHostGateCommand({ command: "sleep 10", cwd, timeoutMs: 80 });
  assert.equal(out.ok, false);
  if (!out.ok) {
    assert.equal(out.timedOut, true);
    assert.match(formatHostGateFailure("sleep 10", out), /timed out/);
  }
});

test("formatHostGateFailure：maxBufferExceeded 不写成 failed to start", () => {
  const msg = formatHostGateFailure("npm test", {
    ok: false,
    status: null,
    stdout: "",
    stderr: "",
    maxBufferExceeded: true,
    spawnError: "stdout maxBuffer length exceeded",
  });
  assert.match(msg, /exceeded buffer limit/);
  assert.doesNotMatch(msg, /failed to start/);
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

test("hostGate 身份：无 timeout 为裸字符串（对齐 #22）；timeoutMs 改哈希", () => {
  assert.equal(hostGateIdentity(normalizeHostGate("npm test")!), "npm test");
  assert.equal(hostGateIdentity(normalizeHostGate({ command: "npm test" })!), "npm test");
  assert.deepEqual(hostGateIdentity(normalizeHostGate({ command: "npm test", timeoutMs: 5_000 })!), {
    command: "npm test",
    timeoutMs: 5_000,
  });
  // #22 journal 身份字节：hostGate 值为字符串，不是 { command }
  assert.equal(JSON.stringify({ hostGate: hostGateIdentity(normalizeHostGate("npm test")!) }), '{"hostGate":"npm test"}');

  const a = hashAgentCall("p", undefined, undefined, {}, null, undefined);
  const b = hashAgentCall("p", undefined, undefined, { hostGate: "npm test" }, null, undefined);
  const c = hashAgentCall("p", undefined, undefined, { hostGate: { command: "npm test" } }, null, undefined);
  const d = hashAgentCall(
    "p",
    undefined,
    undefined,
    { hostGate: { command: "npm test", timeoutMs: 5_000 } },
    null,
    undefined,
  );
  assert.notEqual(a, b);
  assert.equal(b, c);
  assert.notEqual(b, d);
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

test("hostGate 对象形：自定义 timeoutMs 超时", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-obj-"));
  const script = `
    export const meta = { name: "hg-obj", description: "fail" };
    return await agent("go", {
      hostGate: { command: "sleep 10", timeoutMs: 80 },
      label: "a",
    });
  `;
  await assert.rejects(
    () => runWorkflow(script, { agent: stubAgent("x"), cwd, persistLogs: false }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.HOST_GATE_FAILED &&
      /timed out/.test(err.message),
  );
});

test("hostGate 对象形：成功", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-objok-"));
  const script = `
    export const meta = { name: "hg-obj-ok", description: "ok" };
    return await agent("go", {
      hostGate: { command: "exit 0", timeoutMs: 5_000 },
      label: "a",
    });
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent("payload"),
    cwd,
    persistLogs: false,
  });
  assert.equal(result.result, "payload");
});

test("budget.spentCost / remainingCost：与 costBudget 对齐", async () => {
  const agent = {
    async run(_p: string, opts?: AgentRunOptionsLike) {
      opts?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 10, cost: 2.5 });
      return "ok";
    },
  };
  const script = `
    export const meta = { name: "cost-view", description: "ok" };
    const before = { costTotal: budget.costTotal, spentCost: budget.spentCost(), remainingCost: budget.remainingCost() };
    await agent("one", { label: "a" });
    return {
      before,
      after: { spentCost: budget.spentCost(), remainingCost: budget.remainingCost() },
    };
  `;
  const { result } = await runWorkflow(script, {
    agent,
    cwd: process.cwd(),
    persistLogs: false,
    costBudget: 10,
  });
  const r = result as {
    before: { costTotal: number | null; spentCost: number; remainingCost: number };
    after: { spentCost: number; remainingCost: number };
  };
  assert.equal(r.before.costTotal, 10);
  assert.equal(r.before.spentCost, 0);
  assert.equal(r.before.remainingCost, 10);
  assert.equal(r.after.spentCost, 2.5);
  assert.equal(r.after.remainingCost, 7.5);
});

test("budget.costTotal 未设：remainingCost 为 Infinity", async () => {
  const { result } = await runWorkflow(
    `
    export const meta = { name: "cost-free-view", description: "ok" };
    return { costTotal: budget.costTotal, remainingCost: budget.remainingCost(), spentCost: budget.spentCost() };
  `,
    { agent: stubAgent("x"), cwd: process.cwd(), persistLogs: false },
  );
  const r = result as { costTotal: null; remainingCost: number; spentCost: number };
  assert.equal(r.costTotal, null);
  assert.equal(r.remainingCost, Infinity);
  assert.equal(r.spentCost, 0);
});
