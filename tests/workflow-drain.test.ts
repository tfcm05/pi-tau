/**
 * 终止排水的时限回归（`runWorkflow` 的 `finally` 尾部）。
 *
 * 被守护的缺陷：旧实现只在**每轮循环开头**比较一次剩余时间，然后
 * `await Promise.allSettled(...)`——而 allSettled 是不可打断的。一个忽略
 * AbortSignal 的 runner 让它在第一轮就永远 settle 不了，循环再也进不了
 * 第二轮，于是 `RUN_DRAIN_TIMEOUT_MS` 那个兜底成了死代码，运行永远停在
 * "running"。修法是把等待本身放进 `Promise.race`，让时限**真正能打断等待**。
 *
 * 触发路径刻意选「脚本没 await 的 agent()」：只有这类调用才会活到排水阶段
 * （被 await 的调用由脚本自己的控制流处理，根本走不到这里）。被 await 的
 * 调用在运行中挂住属于 `agentTimeoutMs` 的职责，不是本文件的主题。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { runWorkflow } from "../src/workflow/index.js";

/** 起一个 agent() 但**不 await**——脚本立即返回，调用留在排水集合里。 */
const UNATTENDED_HANGING_AGENT = `
  export const meta = { name: "drain_probe", description: "unawaited hanging agent" }
  void agent("hang", {})
  return "script returned"
`;

/**
 * 起一个 agent() 但不 await；agent 内部先触发外部 abort 再永久挂住。
 *
 * abort 必须由 agent 自己发起：这样中止与「排水已在等待」是交错的，而不是
 * 在中止后才进入排水。agent 收到 abort 后**故意忽略**它（返回永不 settle 的
 * promise），模拟协作式中止失效的 runner。
 */
const UNATTENDED_HANGING_AGENT_WITH_ABORT = `
  export const meta = { name: "drain_abort_probe", description: "unawaited agent that ignores abort" }
  void agent("hang", {})
  return "script returned"
`;

const HANG = () => new Promise<never>(() => {});

test("忽略中止的在途调用不会把运行卡死——排水在时限内放弃它", async () => {
  const controller = new AbortController();
  const agent = {
    async run(): Promise<unknown> {
      // 让 runWorkflow 进入排水之后（脚本已返回）再触发中止。
      controller.abort();
      return HANG();
    },
  };

  const started = Date.now();
  const result = await runWorkflow(UNATTENDED_HANGING_AGENT, {
    agent,
    cwd: process.cwd(),
    signal: controller.signal,
    drainAbortGraceMs: 120,
  });
  const elapsed = Date.now() - started;

  // 脚本自己的结果照常返回——放弃的是**在途调用**，不是这次运行。
  assert.equal(result.result, "script returned");
  // 关键断言：旧实现在这里会永久挂起（实测被 timeout 杀死，退出码 124）。
  // 上界给得很松（5s），因为要判的是「能否返回」而不是「有多快」；
  // 120ms 的宽限加上环境抖动远低于它。
  assert.ok(elapsed < 5_000, `排水必须在宽限内放弃在途调用；实测 ${elapsed}ms`);
});

test("未中止时不套用中止宽限——宽限只在 abort 已触发后收紧", async () => {
  // 若实现把宽限无条件套上去，这个用例会因为 60ms 就放弃而看不到「排空完成」；
  // 反过来，若实现完全没有时限，它会挂住。
  //
  // gate 必须**在启动前**建好：若改成「回调里赋值 release，稍后再调」，
  // 一旦 agent 尚未起跑就会丢释放信号，那个调用永不结算——测试自己变成挂起源。
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = {
    async run(): Promise<unknown> {
      await gate;
      return "settled normally";
    },
  };

  const started = Date.now();
  const pending = runWorkflow(UNATTENDED_HANGING_AGENT, {
    agent,
    cwd: process.cwd(),
    drainAbortGraceMs: 60,
  });

  // 200ms 才放行：宽限是 60ms，若实现把它无条件套上去，运行就会在放行前
  // 提前返回，下面「至少等满 200ms」的断言随之失败。
  setTimeout(() => release?.(), 200);
  const result = await pending;
  assert.equal(result.result, "script returned", "运行结果不受排水影响");
  assert.ok(Date.now() - started >= 200, "不该在任何调用结算前就返回");
});

test("abort 唤醒排水：中止触发后无需等某个调用自行结算", async () => {
  // 这条守护的是 abortWake。没有它，排水会一直卡在等待上，宽限再短也要等
  // 某个在途调用结算才生效——而这里没有任何调用会结算。
  const controller = new AbortController();
  const agent = {
    async run(): Promise<unknown> {
      // 用 setTimeout 让中止发生得比排水进入稍晚，确保走的是 "wake" 分支
      // 而不是「进入时已中止」的路径。
      setTimeout(() => controller.abort(), 30);
      return HANG();
    },
  };

  const started = Date.now();
  const result = await runWorkflow(UNATTENDED_HANGING_AGENT_WITH_ABORT, {
    agent,
    cwd: process.cwd(),
    signal: controller.signal,
    drainAbortGraceMs: 100,
  });

  assert.equal(result.result, "script returned");
  assert.ok(Date.now() - started < 5_000, "abort 必须唤醒排水而不是干等");
});

test("drainAbortGraceMs: Infinity 退回无界等待（调用方声明在途调用一定会结算）", async () => {
  // Infinity 表示「不用宽限」：即使 abort 已触发也一直等在途调用结算，因为没有
  // 哪个调用可被安全放弃。用一个稍后才放行的 gate 验证它确实等到了，而不是
  // 把 Infinity 当成了某个有限宽限而早早放弃。
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = {
    async run(): Promise<unknown> {
      await gate;
      return "late but settled";
    },
  };

  const started = Date.now();
  const pending = runWorkflow(UNATTENDED_HANGING_AGENT, {
    agent,
    cwd: process.cwd(),
    drainAbortGraceMs: Number.POSITIVE_INFINITY,
  });

  setTimeout(() => release?.(), 200);
  const result = await pending;

  assert.equal(result.result, "script returned");
  assert.ok(Date.now() - started >= 200, "Infinity 必须真的等到在途调用结算");
});

test("非法 drainAbortGraceMs 回退默认并记日志，不抛错", async () => {
  const logs: string[] = [];
  const result = await runWorkflow(UNATTENDED_HANGING_AGENT, {
    agent: { async run() { return "ok"; } },
    cwd: process.cwd(),
    drainAbortGraceMs: 0,
    onLog: (message) => logs.push(message),
  });

  assert.equal(result.result, "script returned");
  // 只断言稳定标记（参数名），不绑文案语言：用户可见日志按 i18n 规则是中文，
  // 而参数名等标识符保持英文。
  assert.ok(
    logs.some((line) => line.includes("drainAbortGraceMs")),
  );
});
