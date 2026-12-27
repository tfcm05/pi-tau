/**
 * agent({ hostGate }) 宿主命令门 + run-level costBudget 软预算。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";
import { runWorkflow } from "../../../src/workflow/index.js";
import { hashAgentCall } from "../../../src/workflow/dispatch/value.js";
import {
  bindHostGateToRoot,
  formatHostGateFailure,
  HOST_GATE_MAX_OUTPUT_BYTES,
  hostGateIdentity,
  mergeHostGateEnv,
  normalizeHostGate,
  normalizeHostGateEnv,
  resolveHostGateCwd,
  runHostGateCommand,
} from "../../../src/workflow/dispatch/host-gate.js";
import type { AgentRunOptionsLike } from "../../helpers/agent-opts.js";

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
  assert.deepEqual(normalizeHostGate({ command: "npm test", forceOnReplay: true }), {
    command: "npm test",
    forceOnReplay: true,
  });
  assert.throws(() => normalizeHostGate({ command: "x", forceOnReplay: "yes" } as unknown), /forceOnReplay/);
  assert.deepEqual(normalizeHostGate({ command: "npm test", cwd: "/tmp/x", env: { FOO: "1" } }), {
    command: "npm test",
    cwd: "/tmp/x",
    env: { FOO: "1" },
  });
  assert.throws(() => normalizeHostGate({ command: "x", env: { API_KEY: "s" } }), /sensitive key/);
  assert.throws(() => normalizeHostGateEnv({ FOO: 1 } as unknown), /must be a string/);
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
  // 9 KiB > 旧 clip/maxBuffer 共用的 8 KiB；须成功而非 ERR_CHILD_PROCESS_STDIO_MAXBUFFER。
  // 用 process.execPath 而非 PATH 上的裸 `node`：版本管理器（mise/asdf/nvm）的 shim 在
  // 已激活的子进程环境里会拒绝再次解析（__MISE_SHIM），让本用例假失败于环境而非产品行为。
  const out = await runHostGateCommand({
    command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(9 * 1024))"`,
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
      err.retryable === false &&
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

test("hostGate 身份：无 timeout/cwd/env 为裸字符串；显式字段改哈希", () => {
  assert.equal(hostGateIdentity(normalizeHostGate("npm test")!), "npm test");
  assert.equal(hostGateIdentity(normalizeHostGate({ command: "npm test" })!), "npm test");
  assert.deepEqual(hostGateIdentity(normalizeHostGate({ command: "npm test", forceOnReplay: true })!), {
    command: "npm test",
    forceOnReplay: true,
  });
  assert.deepEqual(hostGateIdentity(normalizeHostGate({ command: "npm test", timeoutMs: 5_000 })!), {
    command: "npm test",
    timeoutMs: 5_000,
  });
  assert.deepEqual(hostGateIdentity(normalizeHostGate({ command: "npm test", cwd: "/tmp/a" })!), {
    command: "npm test",
    cwd: "/tmp/a",
  });
  assert.deepEqual(hostGateIdentity(normalizeHostGate({ command: "npm test", env: { Z: "1", A: "2" } })!), {
    command: "npm test",
    env: { A: "2", Z: "1" },
  });
  // journal 身份字节：hostGate 值为字符串，不是 { command }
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
  const e = hashAgentCall(
    "p",
    undefined,
    undefined,
    { hostGate: { command: "npm test", cwd: "/tmp/a" } },
    null,
    undefined,
  );
  const f = hashAgentCall("p", undefined, undefined, { maxCost: 1.5 }, null, undefined);
  assert.notEqual(a, b);
  assert.equal(b, c);
  assert.notEqual(b, d);
  assert.notEqual(b, e);
  assert.notEqual(a, f);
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
  const journal = new Map<string, { index: number; runId: string; hash: string; result: unknown; boundary?: { boundarySha256: string } }>();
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
        ...(entry.boundary ? { boundary: entry.boundary } : {}),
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
    replayJournal: journal,
  });
  assert.equal(second.result, "live");
  assert.equal(Number(readFileSync(counter, "utf8")), 1, "hostGate must not re-run on journal replay");
});

test("forceOnReplay：回放时门失败 → HOST_GATE_FAILED，不返回缓存结果", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "dw-hostgate-force-replay-"));
  const gateFile = join(cwd, "gate-mode.txt");
  writeFileSync(gateFile, "ok");
  // 首次成功；回放时改为失败，验证 forceOnReplay 真拦缓存返回
  const gateCmd = `test "$(cat gate-mode.txt)" = "ok"`;
  const script = `
    export const meta = { name: "hg-force-replay", description: "ok" };
    return await agent("go", {
      hostGate: { command: ${JSON.stringify(gateCmd)}, forceOnReplay: true },
      label: "a",
    });
  `;
  const journal = new Map<string, { index: number; runId: string; hash: string; result: unknown; boundary?: { boundarySha256: string } }>();
  const runId = "hostgate-force-replay-run";
  const liveFacts: string[] = [];
  const first = await runWorkflow(script, {
    agent: stubAgent("cached-payload"),
    cwd,
    persistLogs: false,
    runId,
    onCallFact: (fact) => { liveFacts.push(fact.kind); },
    onAgentJournal: (entry) => {
      const id = entry.runId ?? runId;
      journal.set(`${id}:${entry.index}`, {
        index: entry.index,
        runId: id,
        hash: entry.hash,
        result: entry.result,
        ...(entry.boundary ? { boundary: entry.boundary } : {}),
      });
    },
  });
  assert.equal(first.result, "cached-payload");
  assert.ok(journal.size >= 1);
  assert.deepEqual(liveFacts, ["accepted", "attempt-started", "attempt-settled", "host-gate-started", "host-gate-settled"]);
  const replayFacts: { kind: string; replay?: boolean }[] = [];
  let successes = 0;

  writeFileSync(gateFile, "deny");
  await assert.rejects(
    () =>
      runWorkflow(script, {
        agent: {
          async run() {
            throw new Error("runner must not run on journal hit");
          },
        },
        cwd,
        persistLogs: false,
        runId,
        replayJournal: journal,
        onCallFact: (fact) => { replayFacts.push(fact); },
        onAgentEnd: (event) => { if (!event.error) successes++; },
      }),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.HOST_GATE_FAILED &&
      err.retryable === false,
  );
  assert.deepEqual(replayFacts.map((f) => [f.kind, f.replay]), [["accepted", undefined], ["host-gate-started", true], ["host-gate-settled", true]]);
  assert.equal(successes, 0, "failed replay gate must not publish cached success");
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
      err.retryable === false,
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


test("hostGate cwd：对象形覆盖 agent cwd，且须在运行根内", async () => {
  const root = mkdtempSync(join(tmpdir(), "dw-hg-cwd-obj-"));
  const gateDir = join(root, "gate-only");
  mkdirSync(gateDir);
  writeFileSync(join(gateDir, "gate-marker.txt"), "yes");
  const agentDir = join(root, "agent-cwd");
  mkdirSync(agentDir);
  const script = `
    export const meta = { name: "hg-cwd-obj", description: "ok" };
    return await agent("go", {
      hostGate: { command: "test -f gate-marker.txt", cwd: ${JSON.stringify(gateDir)} },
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

  await assert.rejects(
    async () => {
      const script2 = `
        export const meta = { name: "hg-cwd-out", description: "fail" };
        return await agent("go", {
          hostGate: { command: "exit 0", cwd: ${JSON.stringify("/tmp")} },
          label: "a",
        });
      `;
      await runWorkflow(script2, { agent: stubAgent("x"), cwd: root, persistLogs: false });
    },
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
      /run root/.test(err.message),
  );
});

test("hostGate env：覆盖可见且敏感键拒", async () => {
  const root = mkdtempSync(join(tmpdir(), "dw-hg-env-"));
  const hostGate = {
    command: `${JSON.stringify(process.execPath)} -e "if (process.env.DW_HOSTGATE_PROBE !== 'from-gate') process.exit(2)"`,
    env: { DW_HOSTGATE_PROBE: "from-gate" },
  };
  const script = `
    export const meta = { name: "hg-env", description: "ok" };
    return await agent("go", {
      hostGate: ${JSON.stringify(hostGate)},
      label: "a",
    });
  `;
  const result = await runWorkflow(script, {
    agent: stubAgent("ok"),
    cwd: root,
    persistLogs: false,
  });
  assert.equal(result.result, "ok");

  await assert.rejects(
    () =>
      runWorkflow(
        `
        export const meta = { name: "hg-env-bad", description: "fail" };
        return await agent("go", {
          hostGate: { command: "exit 0", env: { OPENAI_API_KEY: "sk" } },
          label: "a",
        });
      `,
        { agent: stubAgent("x"), cwd: root, persistLogs: false },
      ),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
      /sensitive key/.test(err.message),
  );

  const merged = mergeHostGateEnv({ FOO: "bar" }, { PATH: "/bin", FOO: "old" });
  assert.equal(merged.FOO, "bar");
  assert.equal(merged.PATH, "/bin");

  const seal = mkdtempSync(join(tmpdir(), "dw-hg-seal-"));
  const nested = join(seal, "n");
  mkdirSync(nested);
  assert.equal(resolveHostGateCwd(nested, seal), realpathSync(nested));
  const bound = bindHostGateToRoot(normalizeHostGate({ command: "x", cwd: nested })!, seal);
  assert.equal(bound.cwd, realpathSync(nested));
});

test("agent maxCost：超额 COST_BUDGET_EXHAUSTED；未超额通过", async () => {
  const agent = {
    async run(_p: string, opts?: AgentRunOptionsLike) {
      opts?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 10, cost: 2.0 });
      return "ok";
    },
  };
  await assert.rejects(
    () =>
      runWorkflow(
        `
        export const meta = { name: "maxcost-fail", description: "fail" };
        return await agent("one", { label: "a", maxCost: 1.0 });
      `,
        { agent, cwd: process.cwd(), persistLogs: false },
      ),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.COST_BUDGET_EXHAUSTED &&
      /maxCost exceeded/.test(err.message) &&
      err.retryable === false,
  );

  const ok = await runWorkflow(
    `
      export const meta = { name: "maxcost-ok", description: "ok" };
      return await agent("one", { label: "a", maxCost: 2.0 });
    `,
    { agent, cwd: process.cwd(), persistLogs: false },
  );
  assert.equal(ok.result, "ok");

  await assert.rejects(
    () =>
      runWorkflow(
        `
        export const meta = { name: "maxcost-bad", description: "fail" };
        return await agent("one", { label: "a", maxCost: 0 });
      `,
        { agent: stubAgent("x"), cwd: process.cwd(), persistLogs: false },
      ),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
      /maxCost/.test(err.message),
  );
});
