/**
 * `UsageLimitScheduler` 的自动恢复尝试计数（上游语义）。
 *
 * 核心不变式：**该字段的拥有者是 WorkflowManager，不是调度器**。调度器过去在
 * 微任务里直接 `persistence.save({...current, autoReattachAttempts})`——那是条
 * 旁路，紧随其后的 `writeRunToDisk` 写的是全新对象字面量、根本不知道这个字段，
 * 于是计数被抹掉、重启后放弃上限从头开始（无限重试）。现在它经
 * `manager.recordAutoReattachAttempts()` 走。
 *
 * 这里用替身而非真管理器：要观察的是**路由**（调度器是否经管理器写入、是否
 * 传了净化后的值），那是调度器自己的契约；管理器侧的真实落地由
 * tests/unit/workflow/infra-run-record-store.test.ts 覆盖。
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { PersistedRunState, RunPersistence } from "../../../src/workflow/infra/persistence/run.js";
import { sanitizeAutoReattachAttempts } from "../../../src/workflow/infra/persistence/run.js";
import { classifyProviderLimit } from "../../../src/workflow/infra/runtime/errors.js";
import {
  computeAutoReattachDelayMs,
  parseResetHintMs,
  type SchedulableWorkflowManager,
  UsageLimitScheduler,
} from "../../../src/workflow/manager/usage-limit.js";

// ---- 测试替身 ---------------------------------------------------------------

/** 确定性、手动推进的假时钟 + 同步假计时器。 */
function createFakeClock(startMs = 0) {
  let current = startMs;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    setTimer: (fn: () => void, ms: number): number => {
      const id = nextId++;
      pending.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle: unknown): void => {
      pending.delete(handle as number);
    },
    fireAll(): void {
      const toFire = [...pending.entries()].sort((a, b) => a[0] - b[0]);
      pending.clear();
      for (const [, { fn }] of toFire) fn();
    },
    pendingCount: () => pending.size,
    /** 当前已启动计时器的延迟列表（升序），用于断言武装的具体时长。 */
    pendingDelays: () => [...pending.values()].map((t) => t.ms).sort((a, b) => a - b),
  };
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

class FakePersistence {
  private runs = new Map<string, PersistedRunState>();

  seed(run: PersistedRunState): void {
    this.runs.set(run.runId, run);
  }

  get(runId: string): PersistedRunState | undefined {
    return this.runs.get(runId);
  }

  list(): PersistedRunState[] {
    return [...this.runs.values()];
  }

  asRunPersistence(): RunPersistence {
    return {
      save: (state: PersistedRunState) => {
        this.runs.set(state.runId, { ...state, updatedAt: new Date().toISOString() });
      },
      load: (runId: string) => this.runs.get(runId) ?? null,
      loadPreview: (runId: string) => this.runs.get(runId) ?? null,
      list: () => [...this.runs.values()],
      delete: (runId: string) => this.runs.delete(runId),
      acquireRunLease: () => null,
      releaseRunLease: () => {},
      getRunsDir: () => "/fake-runs",
    } as unknown as RunPersistence;
  }
}

class FakeManager extends EventEmitter implements SchedulableWorkflowManager {
  readonly persistence = new FakePersistence();
  resumeImpl: (runId: string) => Promise<boolean> = async () => false;
  /** 每次经管理器记录时留痕，用来断言**路由**而非只是最终落盘值。 */
  readonly recorded: Array<{ runId: string; attempts: number }> = [];

  listAllRuns(): PersistedRunState[] {
    return this.persistence.list();
  }

  async reattachRun(runId: string): ReturnType<SchedulableWorkflowManager["reattachRun"]> {
    return await this.resumeImpl(runId)
      ? { kind: "accepted", value: { action: "reattach", runId, executionSeq: 1, state: "running" } }
      : { kind: "rejected", reason: "LEASE_BUSY" };
  }

  getPersistence(): RunPersistence {
    return this.persistence.asRunPersistence();
  }

  recordAutoReattachAttempts(runId: string, attempts: number): void {
    this.recorded.push({ runId, attempts });
    // 替身没有活运行表：直接合并进持久化，对应真实管理器的“非活运行”路径。
    const persistence = this.persistence.asRunPersistence();
    const current = persistence.load(runId);
    if (!current) return;
    persistence.save({ ...current, autoReattachAttempts: attempts });
  }
}

// jitterRatio: 0 —— 类默认是 0.1 抖动，测试默认要确定性；需要抖动的用例自己覆盖。
const TUNABLES = { minDelayMs: 1, maxDelayMs: 100, jitterRatio: 0 };

function makeRun(overrides: Partial<PersistedRunState> = {}): PersistedRunState {
  // 默认状态是 "running" 而非 "detached"：多数用例只为让 handlePaused() 的
  // autoReattach 退出选择查询有个东西可读。状态为 "detached" 且原因是 usage_limit
  // 的运行会被构造函数里的冷启动重挂拾取，所以那类用例要自己显式声明。
  return {
    runId: "run-1",
    workflowName: "test_workflow",
    script: "export const meta = { name: 'test_workflow', description: 'd' }",
    status: "running",
    agents: [],
    logs: [],
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as PersistedRunState;
}

// ---- 计数经管理器路由 --------------------------------------------------

test("活暂停把武装的尝试计数经管理器记录，而不是直接写持久化", async () => {
  const manager = new FakeManager();
  // 种子用 running：paused + usage_limit 的记录会被构造函数里的冷启动重挂
  // 拾取并先记一次，那会让本用例观察的“活暂停”路径混入另一个来源。
  manager.persistence.seed(makeRun());
  const clock = createFakeClock();
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
  });

  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "resets in 10m" });
  await flush();

  assert.deepEqual(
    manager.recorded,
    [{ runId: "run-1", attempts: 1 }],
    "调度器必须经 recordAutoReattachAttempts 记录，那是唯一能活过下一次 writeRunToDisk 的路径",
  );
  assert.equal(manager.persistence.get("run-1")?.autoReattachAttempts, 1);
  scheduler.dispose();
});

test("missing reset evidence does not arm or consume an automatic ticket", async () => {
  const manager = new FakeManager();
  const clock = createFakeClock();
  manager.persistence.seed(makeRun({ status: "detached", pauseReason: "usage_limit" }));
  const scheduler = new UsageLimitScheduler(manager, { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...TUNABLES });
  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "unknown" });
  assert.equal(clock.pendingCount(), 0);
  assert.deepEqual(manager.recorded, []);
  scheduler.dispose();
});

test("early timer wake-up cannot dispatch before the provider reset", async () => {
  const manager = new FakeManager();
  let requests = 0;
  manager.resumeImpl = async () => { requests++; return true; };
  const clock = createFakeClock();
  manager.persistence.seed(makeRun({ resetHint: "resets in 10m" }));
  const scheduler = new UsageLimitScheduler(manager, { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...TUNABLES });
  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "resets in 10m" });
  manager.persistence.seed(makeRun({ status: "detached", pauseReason: "usage_limit", resetHint: "resets in 10m", autoReattachAttempts: 1 }));
  clock.advance(100);
  clock.fireAll();
  await flush();
  assert.equal(requests, 0);
  assert.deepEqual(manager.recorded, [{ runId: "run-1", attempts: 1 }]);
  clock.advance(10 * 60_000 - 100);
  clock.fireAll();
  await flush();
  assert.equal(requests, 1);
  scheduler.dispose();
});
test("冷启动在缺失计数器上把武装的尝试写穿（非活运行路径）", async () => {
  const manager = new FakeManager();
  const clock = createFakeClock();
  manager.persistence.seed(
    makeRun({
      status: "detached",
      pauseReason: "usage_limit",
      resetHint: "resets in 10m",
      // autoReattachAttempts 刻意缺席（早于该字段的记录）
    }),
  );
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
  });
  await flush();

  assert.deepEqual(manager.recorded, [{ runId: "run-1", attempts: 1 }]);
  assert.equal(
    manager.persistence.get("run-1")?.autoReattachAttempts,
    1,
    "在缺失计数上武装第 1 次尝试是一个变化值，必须落盘",
  );
  scheduler.dispose();
});

test("未与调度器住同一进程的运行，其计数必须能跨冷启动接续", async () => {
  // 落盘的计数是重启之后唯一的连续性来源：它若被抹掉，放弃上限就重置，
  // 于是一个持续撞墙的运行会无限重试。
  const manager = new FakeManager();
  const clock = createFakeClock();
  manager.persistence.seed(
    makeRun({
      status: "detached",
      pauseReason: "usage_limit",
      resetHint: "resets in 10m",
      autoReattachAttempts: 3,
    }),
  );
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
  });
  await flush();

  assert.deepEqual(
    manager.recorded,
    [{ runId: "run-1", attempts: 3 }],
    "重装的是已计数但未触发的第 3 次尝试（重启本身不消耗退避预算），而不是从头开始",
  );
  scheduler.dispose();
});

test("冷启动跳过已越过放弃上限的哨兵计数（静默，不重新记放弃诊断）", async () => {
  // 持久化值 > maxAttempts 是 arm() 冻结的放弃哨兵：该运行在重启前就已
  // 放弃，冷启动不得再武装计时器、不得再写盘、不得重复记录诊断。
  const manager = new FakeManager();
  const clock = createFakeClock();
  const diagnostics: string[] = [];
  manager.persistence.seed(
    makeRun({
      status: "detached",
      pauseReason: "usage_limit",
      resetHint: "resets in 10m",
      autoReattachAttempts: 6, // 默认 maxAttempts 5 的哨兵值
    }),
  );
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onDiagnostic: (m) => diagnostics.push(m),
    ...TUNABLES,
  });
  await flush();

  assert.equal(clock.pendingCount(), 0, "已放弃的运行不再武装计时器");
  assert.deepEqual(manager.recorded, [], "不再写盘");
  assert.deepEqual(diagnostics, [], "不再重复放弃诊断");
  scheduler.dispose();
});

// ---- 计数净化 ----------------------------------------------------------

test("sanitizeAutoReattachAttempts: 只放行非负整数，其余归于 undefined", () => {
  assert.equal(sanitizeAutoReattachAttempts(0), 0);
  assert.equal(sanitizeAutoReattachAttempts(7), 7);
  for (const bad of [undefined, null, "3", Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5, {}, []]) {
    assert.equal(sanitizeAutoReattachAttempts(bad), undefined, `${String(bad)} 必须被拒`);
  }
});

test("损坏的落盘计数被忽略，从 0 起算（而不是产出 NaN 延迟）", async () => {
  for (const corrupt of [Number.NaN, -5, "9" as unknown as number]) {
    const manager = new FakeManager();
    const clock = createFakeClock();
    manager.persistence.seed(
      makeRun({ status: "detached", pauseReason: "usage_limit", resetHint: "resets in 10m", autoReattachAttempts: corrupt }),
    );
    const scheduler = new UsageLimitScheduler(manager, {
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      ...TUNABLES,
    });
    await flush();

    assert.deepEqual(
      manager.recorded,
      [{ runId: "run-1", attempts: 1 }],
      `损坏计数 ${String(corrupt)} 必须被当作 0 → 武装第 1 次`,
    );
    scheduler.dispose();
  }
});

// ---- 顺带把两个纯函数钉住（它们决定了等待时长，此前无覆盖） --------------------

test("computeAutoReattachDelayMs: 退避随尝试次数增长，并被上下限夹住", () => {
  const base = {
    resetDelayMs: 60_000,
    elapsedMs: 0,
    minDelayMs: 1_000,
    maxDelayMs: 10_000,
  };
  assert.equal(computeAutoReattachDelayMs({ ...base, attempts: 1 }), 10_000, "60s 起点×1 已超上限 → 封顶");
  assert.equal(
    computeAutoReattachDelayMs({ ...base, resetDelayMs: 1_000, attempts: 1 }),
    1_000,
    "1s 起点低于下限 → 抬到下限",
  );
  assert.equal(computeAutoReattachDelayMs({ ...base, resetDelayMs: 1_000, attempts: 2 }), 2_000, "每次尝试翻倍");
  assert.equal(
    computeAutoReattachDelayMs({ ...base, resetDelayMs: 1_000, attempts: 9 }),
    10_000,
    "指数增长必须封顶，不得溢出",
  );
  assert.equal(
    computeAutoReattachDelayMs({ ...base, resetDelayMs: 30_000, attempts: 1, elapsedMs: 10_000 }),
    1_000,
    "流逝时间在退避与封顶**之后**才减：30s 封顶到 10s，再减 10s 流逝 → 落回下限",
  );
});

test("parseResetHintMs: 只认能识别的单位组合，认不出来时返回 undefined", () => {
  assert.equal(parseResetHintMs("resets in 10m"), 600_000);
  assert.equal(parseResetHintMs("Resets in ~3h"), 3 * 3_600_000);
  assert.equal(parseResetHintMs("1h30m"), 90 * 60_000);
  assert.equal(parseResetHintMs("in 90s"), 90_000);
  // 认不出来 —— 调用方应回退到固定延迟，而不是猜一个数。
  assert.equal(parseResetHintMs("sometime later"), undefined);
  assert.equal(parseResetHintMs(undefined), undefined);
});

// ---- 重置提示的更多形态 --------------------------------------------------

test("parseResetHintMs: 天与周单位", () => {
  assert.equal(parseResetHintMs("Resets in 2d"), 2 * 86_400_000);
  assert.equal(parseResetHintMs("Resets in 1 week"), 7 * 86_400_000);
  assert.equal(parseResetHintMs("resets in 3 days"), 3 * 86_400_000);
});

test("parseResetHintMs: 非法时钟提示不得被规范化成另一个重置时间", () => {
  for (const hint of ["Try again at 13:20 PM", "Try again at 0:30 AM", "Reset at 3:99 PM; retry in 600 seconds"]) {
    assert.equal(parseResetHintMs(hint), undefined);
  }
});

test("parseResetHintMs: 绝对 ISO 重置时间戳", () => {
  const now = Date.parse("2026-09-17T13:00:00+08:00");
  // Ark/Codex 配额消息的原文形态。
  assert.equal(
    parseResetHintMs("You have exceeded the 5-hour usage quota. It will reset at 2026-09-17 13:20:54 +0800 CST", now),
    1_254_000, // 20m54s
  );
  // 已过去的時間戳钳到 0 而非变负。
  assert.equal(parseResetHintMs("It will reset at 2026-09-17 12:00:00 +0800", now), 0);
});

test("parseResetHintMs: 绝对时钟时间在已过时滚到明天", () => {
  const now = Date.parse("2026-09-17T15:00:00"); // 本地 15:00
  const expected = new Date(now);
  expected.setHours(15, 20, 0, 0);
  assert.equal(parseResetHintMs("Try again at 3:20 PM", now), expected.getTime() - now);
  const rolled = new Date(now);
  rolled.setHours(9, 0, 0, 0);
  rolled.setDate(rolled.getDate() + 1);
  assert.equal(parseResetHintMs("Try again at 9:00 AM", now), rolled.getTime() - now);
});

test("parseResetHintMs: T 形偏移前带空格、以及双空格形态", () => {
  const now = Date.parse("2026-09-17T13:00:00+08:00");
  assert.equal(parseResetHintMs("It will reset at 2026-09-17T13:20:54 +0800", now), 1_254_000);
  assert.equal(parseResetHintMs("It will reset at 2026-09-17 13:20:54  +0800", now), 1_254_000);
});

test("parseResetHintMs: 'resetting at' 时钟形态", () => {
  const now = Date.parse("2026-09-17T15:00:00"); // 本地 15:00
  const expected = new Date(now);
  expected.setHours(15, 20, 0, 0);
  assert.equal(parseResetHintMs("Quota resetting at 3:20 PM", now), expected.getTime() - now);
});

test("parseResetHintMs: 带 Z 后缀的 ISO 时间戳按 UTC 解析而非本地", () => {
  const now = Date.parse("2026-09-17T13:00:00Z");
  assert.equal(parseResetHintMs("It will reset at 2026-09-17T13:20:54Z", now), 1_254_000);
  assert.equal(parseResetHintMs("It will reset at 2026-09-17 13:20:54.123Z", now), 1_254_123);
});

test("parseResetHintMs: 匹配到却解析不了的绝对时间不得落到无关单位上", () => {
  // 绝对时间正则匹配了但时间戳是垃圾：消息别处的 "600 seconds" 绝不能
  // 被当成答案返回（调用方应走回退）。
  assert.equal(parseResetHintMs("It will reset at 2026-13-45 99:99 +0800. Retry-After: 600 seconds", 0), undefined);
});

test("parseResetHintMs: 显式日期钉住时钟分支的那一天", () => {
  const now = Date.parse("2026-09-17T15:00:00"); // 本地 15:00
  const expected = new Date(now);
  expected.setFullYear(2026, 8, 20);
  expected.setHours(15, 20, 0, 0);
  assert.equal(parseResetHintMs("Try again at 3:20 PM on 2026-09-20", now), expected.getTime() - now);
  // 按分钟截断的提示在同一分钟内送达时不得滚一整天。
  const within = new Date(now);
  within.setHours(15, 20, 30, 500);
  assert.equal(parseResetHintMs("Try again at 3:20 PM", within.getTime()), 0);
});

test("classifyProviderLimit: 提取 pi-ai Codex 的 'Try again in ~N min' 提示", () => {
  assert.equal(
    classifyProviderLimit("You have hit your ChatGPT usage limit (plus plan). Try again in ~299 min.").resetHint,
    "Try again in ~299 min",
  );
  // 提取出的提示端到端喂给调度器的解析器。
  assert.equal(
    parseResetHintMs(classifyProviderLimit("usage limit reached. Try again in ~299 min.").resetHint),
    299 * 60_000,
  );
});

test("classifyProviderLimit: Anthropic extra/included usage", () => {
  assert.equal(
    classifyProviderLimit("You're out of extra usage. Add more at claude.ai/settings/usage and keep going.").matched,
    true,
  );
  assert.equal(classifyProviderLimit("You've run out of extra usage").matched, true);
  assert.equal(classifyProviderLimit("out of your included usage").matched, true);
  assert.equal(classifyProviderLimit("ran out of usage examples").matched, false);
});

// ---- 抖动与封顶 ------------------------------------------------------------

test("抖动绝不突破 maxDelayMs 上限（触顶的延迟只向下铺开）", () => {
  const armed = computeAutoReattachDelayMs({
    resetDelayMs: 99 * 3_600_000,
    attempts: 1,
    elapsedMs: 0,
    minDelayMs: 60_000,
    maxDelayMs: 3_600_000,
    jitterRatio: 0.1,
    random: () => 0.999999,
  });
  assert.ok(armed <= 3_600_000, "文档承诺的上限对武装延迟成立");
  assert.ok(armed < 3_600_000, "触顶延迟向下铺开，让同事件暂停的运行去相关");
  assert.ok(armed >= 60_000, "下限仍然成立");
});

test("抖动：恰好等于上限的退避也会铺开（maxDelayMs 上无点质量）", () => {
  const delays = new Set<number>();
  for (const sample of [0, 0.25, 0.5, 0.75, 0.999999]) {
    delays.add(
      computeAutoReattachDelayMs({
        resetDelayMs: 3_600_000,
        attempts: 1,
        elapsedMs: 0,
        minDelayMs: 60_000,
        maxDelayMs: 3_600_000, // 退避恰好 == 上限
        jitterRatio: 0.1,
        random: () => sample,
      }),
    );
  }
  assert.ok([...delays].every((d) => d <= 3_600_000), "每个样本都守住上限");
  assert.ok(delays.size > 1, "同上限队列去相关，而不是全堆在 maxDelayMs");
  assert.ok([...delays].every((d) => d < 3_600_000), "没有样本恰好堆在上限上");
});

test("冷启动流逝时间在退避与原始延迟上限之后才减", () => {
  const params = {
    resetDelayMs: 10 * 60_000,
    attempts: 2,
    elapsedMs: 5 * 60_000,
    minDelayMs: 1_000,
    maxDelayMs: 60 * 60_000,
    jitterRatio: 0,
  };
  assert.equal(computeAutoReattachDelayMs(params), 15 * 60_000, "20m 原始延迟减 5m 流逝");
  assert.equal(
    computeAutoReattachDelayMs({ ...params, attempts: 10, elapsedMs: 30 * 60_000 }),
    30 * 60_000,
    "封顶一小时的武装在 30m 流逝后只剩 30m",
  );
  assert.equal(
    computeAutoReattachDelayMs({ ...params, attempts: 10, elapsedMs: 61 * 60_000 }),
    1_000,
    "已逾期的封顶武装只用重试下限",
  );
});

// ---- 调度器级别的抖动/绝对提示/拒绝上限 --------------------------------------

test("冷启动遇到绝对重置提示时武装真实剩余时间，而非下限", async () => {
  // t=0 暂停，重置在 t+20m54s；进程在 10m 后重启。重装必须是 ~10.9m
  // （reset - now），而不是重复减流逝后得到的 60s 下限。
  const manager = new FakeManager();
  const clock = createFakeClock(0);
  manager.persistence.seed(
    makeRun({
      status: "detached",
      pauseReason: "usage_limit",
      resetHint: "It will reset at 2026-09-17T13:20:54Z",
      autoReattachAttempts: 1,
      updatedAt: new Date(Date.parse("2026-09-17T13:00:00Z")).toISOString(),
    }),
  );
  const pausedNow = Date.parse("2026-09-17T13:00:00Z") + 10 * 60_000;
  const scheduler = new UsageLimitScheduler(manager, {
    now: () => pausedNow,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
    minDelayMs: 60_000,
    maxDelayMs: 6 * 3_600_000,
  });
  await flush();
  assert.deepEqual(clock.pendingDelays(), [1_254_000 - 10 * 60_000], "真实剩余（reset - now），而非下限");
  scheduler.dispose();
});

test("抖动在注入随机源下确定性地铺开相同武装", async () => {
  const manager = new FakeManager();
  manager.persistence.seed(makeRun({ resetHint: "resets in 10m" }));
  const clock = createFakeClock();
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
    minDelayMs: 60_000,
    maxDelayMs: 6 * 3_600_000,
    jitterRatio: 0.1,
    random: () => 0.75, // 固定铺开因子：10m * (0.9 + 0.15) = 10.5m
  });
  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "resets in 10m" });
  assert.deepEqual(clock.pendingDelays(), [Math.round(10 * 60_000 * 1.05)]);
  scheduler.dispose();
});

test("调度器级别：抖动绝不武装超过 maxDelayMs，触顶延迟仍然铺开", async () => {
  const manager = new FakeManager();
  manager.persistence.seed(makeRun({ resetHint: "resets in 99h" }));
  const clock = createFakeClock();
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...TUNABLES,
    minDelayMs: 60_000,
    maxDelayMs: 3_600_000,
    jitterRatio: 0.1,
    random: () => 0.999999,
  });
  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "resets in 99h" });
  const [armed] = clock.pendingDelays();
  assert.ok(armed <= 3_600_000, `武装延迟 ${armed} 不得越过上限`);
  assert.ok(armed < 3_600_000, "触顶延迟仍向下铺开（羊群去相关）");
  assert.ok(armed >= 60_000, "下限仍然成立");
  scheduler.dispose();
});

test("被拒绝的恢复重装会上限封顶，而非永远轮询", async () => {
  const manager = new FakeManager();
  manager.resumeImpl = async () => false; // 结构性拒绝（如租约被他处持有）
  manager.persistence.seed(makeRun({ status: "running", resetHint: "resets in 10m" }));
  const clock = createFakeClock();
  const diagnostics: string[] = [];
  const scheduler = new UsageLimitScheduler(manager, {
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onDiagnostic: (m) => diagnostics.push(m),
    ...TUNABLES,
    maxRefusals: 2,
  });

  manager.emit("detached", { runId: "run-1", reason: "usage_limit", resetHint: "resets in 10m" });
  manager.persistence.seed(makeRun({ status: "detached", pauseReason: "usage_limit", resetHint: "resets in 10m", autoReattachAttempts: 1 }));
  // 触发已武装的计时器：被拒 → 以 minDelayMs 重装（第 1 次拒绝）。
  clock.advance(10 * 60_000);
  clock.fireAll();
  await flush();
  assert.equal(clock.pendingCount(), 1, "第一次拒绝后重装");
  clock.fireAll();
  await flush();
  assert.equal(clock.pendingCount(), 1, "第二次拒绝后重装");
  clock.fireAll();
  await flush();
  assert.equal(clock.pendingCount(), 0, "第三次拒绝越过 maxRefusals → 放弃");
  assert.ok(
    diagnostics.some((m) => m.includes("giving up after 3 refused auto-resume poll(s)")),
    "放弃诊断说出真实拒绝次数（maxRefusals 2 时是 3）",
  );
  scheduler.dispose();
});
