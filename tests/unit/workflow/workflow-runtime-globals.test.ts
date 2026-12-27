/**
 * 沙箱内**本地实现**的运行时全局：parallel / pipeline / phase / log /
 * args / cwd / process / budget。
 *
 * 为什么单独一层：这些全局的 transport 是 LOCAL，脚本在 worker 线程里跑，
 * 宿主侧 `run.ts` 的同名实现**根本不会被调用**——worker 自己有一份。于是
 * 宿主实现写得再对，脚本看到的仍可能是 worker 那份。上游 `workflow-runtime
 * .test.ts` 被 fork 裁剪删掉后，这一层就彻底没人守了。
 *
 * 实测过一次后果：worker 的 pipeline() 只把 `prev` 传给 stage，`original`
 * 与 `index` 恒为 undefined，`pipeline(['x','y','z'], (p, item, i) => i)`
 * 返回 `[null,null,null]` 且不报错——契约写着「each stage receives
 * previousValue, originalItem, and zero-based index」。宿主实现是对的，
 * 所以只读宿主代码永远不会发现。
 *
 * 所以这里一律**经真实 runWorkflow 走一遍 worker**，断脚本里看得见的结果。
 * 运行：npm run test:unit
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runWorkflow } from "../../../src/workflow/index.js";

/** 跑一段脚本并取出它的返回值；关掉日志落盘，测试不该写用户目录。 */
async function run<T>(body: string, options: Parameters<typeof runWorkflow>[1] = {}) {
  return runWorkflow<T>(
    `export const meta = { name: 'runtime_globals', description: 'local transport globals' }\n${body}`,
    { persistLogs: false, ...options },
  );
}

/**
 * 假 agent：用来观察扇出并发度。沙箱里没有 setTimeout（确定性要求），所以
 * 想制造重叠只能靠 agent——它是 RPC，真实等待发生在宿主侧。
 */
function concurrencyProbe() {
  const state = { inFlight: 0, peak: 0 };
  const runner = {
    async run(): Promise<unknown> {
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      // 让出若干轮宏任务，使并发兄弟有机会重叠；不用计时器。
      for (let i = 0; i < 5; i++) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      state.inFlight -= 1;
      return "ok";
    },
  };
  return { state, runner };
}

test("parallel：结果按输入顺序返回", async () => {
  const { result } = await run<{ ordered: string[] }>(`
    let n = 0
    const ordered = await parallel([
      () => agent('a', { label: 'a' }),
      () => agent('b', { label: 'b' }),
      () => 'literal',
    ])
    return { ordered }
  `, {
    agent: { async run(prompt: string) { return prompt; } },
  });
  assert.deepEqual(result.ordered, ["a", "b", "literal"]);
});

test("parallel 拒绝 promise 数组", async () => {
  // 契约要求传入函数而非 promise。worker 侧 parallelLocal 已给出与宿主一致的引导文案。
  const { result } = await run<{ message: string }>(`
    try {
      await parallel([Promise.resolve(1)])
      return { message: 'did not throw' }
    } catch (error) {
      return { message: String(error && error.message) }
    }
  `);
  assert.match(result.message, /expects an array of functions, not promises/);
  assert.match(result.message, /Wrap each call/);
});

test("pipeline：每个 stage 收到前值、原 item 与下标，逐阶段串行", async () => {
  // 这条是回归用例：worker 曾经只传 prev，stage 的 original/index 恒为
  // undefined，且当时无任何测试覆盖——所以静默错了很久。
  const { result } = await run<{ triple: unknown[] }>(`
    const triple = await pipeline(['a', 'b', 'c'], (prev, item, index) => {
      return { prev, item, index }
    })
    return { triple }
  `);
  assert.deepEqual(result.triple, [
    { prev: "a", item: "a", index: 0 },
    { prev: "b", item: "b", index: 1 },
    { prev: "c", item: "c", index: 2 },
  ]);
});

test("pipeline：stage 串行串值，前一个 stage 的输出就是下一个的 prev", async () => {
  const { result } = await run<{ chained: unknown[] }>(`
    const chained = await pipeline([1, 2, 3], (n) => n * 10, (n) => n + 1)
    return { chained }
  `);
  assert.deepEqual(result.chained, [11, 21, 31]);
});

test("pipeline：item 之间并发，而同一 item 的 stage 之间串行", async () => {
  // 每个 item 只调一次 agent。若 item 之间串行，宿主侧永远只有 1 个 agent
  // 在飞；并发则峰值 >1。用 agent 而非 sleep 来观测，因为沙箱没有计时器。
  const probe = concurrencyProbe();
  const { result } = await run<{ peak: number; values: unknown[] }>(
    `const values = await pipeline([1, 2, 3, 4], (n) => agent('go ' + n))
     return { peak: 0, values }`,
    { agent: probe.runner },
  );
  assert.deepEqual(result.values, ["ok", "ok", "ok", "ok"]);
  assert.ok(probe.state.peak > 1, `item 之间应并发，实测宿主侧 agent 峰值 ${probe.state.peak}`);
});

test("pipeline 拒绝非数组 items 与非函数 stage", async () => {
  const { result } = await run<{ items: string; stage: string }>(`
    const out = { items: '', stage: '' }
    try { await pipeline('nope', (x) => x) } catch (e) { out.items = String(e && e.message) }
    try { await pipeline([1], 'nope') } catch (e) { out.stage = String(e && e.message) }
    return out
  `);
  assert.match(result.items, /items must be an array/);
  assert.match(result.stage, /stages must be functions/);
});

test("phase：记录阶段名，并作为运行结果的一部分对外可见", async () => {
  const { phases } = await run(`phase('Alpha')\nphase('Beta')`);
  assert.deepEqual(phases, ["Alpha", "Beta"]);
});

test("log：消息进运行日志，且随返回值一起交还", async () => {
  const lines: string[] = [];
  const { logs } = await run(`log('hello from script')`, { onLog: (line) => lines.push(line) });
  assert.ok(
    logs.some((line) => line.includes("hello from script")),
    `运行日志里应有脚本写的那行，实测 ${JSON.stringify(logs)}`,
  );
});

test("args：原样透传，未提供时为 undefined", async () => {
  const payload = { nested: { list: [1, 2] }, text: "值" };
  const { result } = await run<{ seen: unknown }>(`return { seen: args }`, { args: payload });
  assert.deepEqual(result.seen, payload);

  const { result: absent } = await run<{ seen: unknown }>(`return { seen: args }`);
  assert.equal(absent.seen, undefined);
});

test("cwd 与 process.cwd() 同源，且都取自运行选项", async () => {
  const { result } = await run<{ cwd: string; processCwd: string; same: boolean }>(
    `return { cwd, processCwd: process.cwd(), same: process.cwd() === cwd }`,
    { cwd: "/runtime-globals-cwd" },
  );
  assert.equal(result.cwd, "/runtime-globals-cwd");
  assert.equal(result.processCwd, "/runtime-globals-cwd");
  assert.equal(result.same, true);
});

test("budget：声明了预算时报总额，未声明时为无上限且 remaining 为 Infinity", async () => {
  const { result: unbounded } = await run<{
    total: unknown;
    remaining: unknown;
    spent: number;
    costTotal: unknown;
    remainingCost: unknown;
    spentCost: number;
  }>(
    `return {
      total: budget.total,
      remaining: budget.remaining(),
      spent: budget.spent(),
      costTotal: budget.costTotal,
      remainingCost: budget.remainingCost(),
      spentCost: budget.spentCost(),
    }`,
  );
  assert.equal(unbounded.total, null);
  assert.equal(unbounded.remaining, Infinity);
  assert.equal(unbounded.spent, 0);
  assert.equal(unbounded.costTotal, null);
  assert.equal(unbounded.remainingCost, Infinity);
  assert.equal(unbounded.spentCost, 0);

  const { result: bounded } = await run<{ total: unknown; remaining: unknown; costTotal: unknown; remainingCost: unknown }>(
    `return {
      total: budget.total,
      remaining: budget.remaining(),
      costTotal: budget.costTotal,
      remainingCost: budget.remainingCost(),
    }`,
    { tokenBudget: 500, costBudget: 12 },
  );
  assert.equal(bounded.total, 500);
  assert.equal(bounded.remaining, 500);
  assert.equal(bounded.costTotal, 12);
  assert.equal(bounded.remainingCost, 12);
});

test("verify 的 item / reviewers / threshold / lens 都经 RPC 走到宿主实现", async () => {
  // 回归用例：worker 桩曾写成 `(opts) => call("verify", [opts])`——漏了第一个
  // 参数 item，于是 item 变 undefined、opts 整包丢失，reviewers/threshold/lens
  // 全部静默失效（实测 `{reviewers: 5}` 仍只扇出 2 个 reviewer，`{lens:'source'}`
  // 一字未现）。宿主 quality.ts 的实现一直是正确的，所以只读宿主代码永远发现不了。
  // 上游 quality-stdlib.test.ts 原本守着这三点，被 fork 裁剪删掉后就没人守了。
  const prompts: string[] = [];
  const agent = {
    async run(prompt: string, opts?: { schema?: unknown }) {
      prompts.push(prompt);
      return opts?.schema ? { real: true } : "ok";
    },
  };

  const { result } = await run<{ total: number }>(
    `return await verify('the sky is blue', { reviewers: 3, lens: 'source' })`,
    { agent },
  );

  assert.equal(result.total, 3, "reviewers: 3 应扇出三个评审而不是默认的 2 个");
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) {
    assert.match(prompt, /Focus lens: source/, `lens 应出现在评审提示词里，实测：${prompt}`);
    assert.match(prompt, /the sky is blue/, "待评审的 item 应进入提示词（item 曾整包丢失）");
  }
});

test("verify 的 threshold 参与判定，且通过票数是分母", async () => {
  let votes = 0;
  const agent = {
    async run(_prompt: string, opts?: { schema?: unknown }) {
      if (!opts?.schema) return "ok";
      votes += 1;
      return { real: votes === 1 }; // 1 票通过、2 票驳回
    },
  };

  const { result } = await run<{ real: boolean; realCount: number; total: number }>(
    `return await verify('claim', { reviewers: 3, threshold: 0.75 })`,
    { agent },
  );

  assert.equal(result.realCount, 1);
  assert.equal(result.total, 3);
  assert.equal(result.real, false, "1/3 低于 threshold 0.75，应判为不成立");
});

test("judgePanel 的 judges 数量经 RPC 转发", async () => {
  const labels: string[] = [];
  const agent = {
    async run(_prompt: string, opts?: { schema?: unknown; label?: string }) {
      if (opts?.label) labels.push(opts.label);
      return opts?.schema ? { score: 1 } : "ok";
    },
  };

  const { result } = await run<{ judgments: unknown[] }>(
    `return await judgePanel(['only'], { judges: 4 })`,
    { agent },
  );

  assert.equal(labels.length, 4, "judges: 4 应产生四次评分调用而不是默认的 3 次");
  assert.equal(result.judgments.length, 4);
});

test("completenessCheck 的 taskArgs 与 results 经 RPC 转发", async () => {
  let seen = "";
  const agent = {
    async run(prompt: string, opts?: { schema?: unknown }) {
      if (opts?.schema) seen = prompt;
      return opts?.schema ? { complete: false, missing: ["gap"] } : "ok";
    },
  };

  await run(`return await completenessCheck({ goal: 'MARKER_TASK' }, ['MARKER_RESULT'])`, { agent });

  assert.match(seen, /MARKER_TASK/);
  assert.match(seen, /MARKER_RESULT/);
});
