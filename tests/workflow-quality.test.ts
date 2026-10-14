/**
 * 内置质量 helper 冒烟测试：verify / judgePanel / loopUntilDry / retry / gate。
 *
 * 这层唯一的外部依赖是 QualityHelperContext 五项能力，所以可以用假 agent
 * 直接验证语义，不必启动脚本 VM。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import { type QualityHelperContext, createQualityHelpers } from "../src/workflow/quality.js";
import { WorkflowError, WorkflowErrorCode } from "../src/infra/runtime/errors.js";

/** 建一个可控宿主：记录事件、容量申请与 agent 收到的 prompt。 */
function setup(
  agentImpl: (prompt: string) => unknown = () => ({}),
  overrides: Partial<QualityHelperContext> = {},
) {
  const events: Array<Record<string, unknown>> = [];
  const capacities: number[] = [];
  const prompts: string[] = [];
  const ctx: QualityHelperContext = {
    agent: async (prompt: string) => {
      prompts.push(prompt);
      return agentImpl(prompt);
    },
    parallel: async (thunks) => Promise.all(thunks.map((t) => t())),
    throwIfAborted: () => {},
    ensureAgentCapacity: (slots = 1) => {
      capacities.push(slots);
    },
    emitRuntimeEvent: (event) => {
      events.push(event as unknown as Record<string, unknown>);
    },
    ...overrides,
  };
  return { helpers: createQualityHelpers(ctx), events, capacities, prompts };
}

test("verify: 默认 2 位评审，容量申请与扇出同源，事件成对", async () => {
  const { helpers, events, capacities } = setup(() => ({ real: true, reason: "ok" }));
  const verdict = await helpers.verify("some claim");
  assert.equal(verdict.total, 2);
  assert.equal(verdict.realCount, 2);
  assert.equal(verdict.real, true);
  assert.deepEqual(capacities, [2], "不能各自换算出不同数量");
  assert.deepEqual(
    events.map((e) => [e.type, e.stage, e.helper]),
    [
      ["quality", "start", "verify"],
      ["quality", "end", "verify"],
    ],
  );
});

test("verify: 阈值与空投票", async () => {
  const allFalse = setup(() => ({ real: false }));
  const v1 = await allFalse.helpers.verify("x", { reviewers: 3, threshold: 0.34 });
  assert.equal(v1.real, false, "0/3 不该通过");
  assert.equal(v1.total, 3);

  const mixed = setup((p) => ({ real: p.includes("Focus lens: hard") }));
  const v2 = await mixed.helpers.verify("x", { reviewers: 4, lens: ["easy", "hard"], threshold: 0.5 });
  assert.equal(v2.realCount, 2, "lens 轮换应让一半评审看到 hard");
  assert.equal(v2.real, true, "2/4 达到 0.5 阈值（>=）");

  const abstain = setup(() => null);
  const v3 = await abstain.helpers.verify("x");
  assert.equal(v3.real, false, "无有效投票时弃权为 false，不得凭空判定为真");
  assert.equal(v3.total, 0);
});

test("judgePanel: 稀疏候选不占槽位，平分按输入下标稳定打破", async () => {
  const attempts = ["A", , "B"]; // 索引 1 是空洞
  const { helpers, capacities } = setup((p) => ({ score: p.includes("\nA") ? 0.7 : 0.3 }));
  const best = await helpers.judgePanel(attempts, { judges: 2 });
  assert.equal(best.index, 0);
  assert.ok(Math.abs(best.score - 0.7) < 1e-9);
  assert.deepEqual(capacities, [2 * 2], "2 个候选 × 2 位评审，空洞不占容量");

  const tie = setup(() => ({ score: 0.5 }));
  const tied = await tie.helpers.judgePanel(["A", "B"], { judges: 1 });
  assert.equal(tied.index, 0, "平分时应选下标更小的候选");

  // 运行时防御：非数组输入当作“没有候选”（签名上应传 unknown[]，此处故意越过类型验证行为）。
  const empty = await setup(() => ({ score: 1 })).helpers.judgePanel("不是数组" as unknown as unknown[]);
  assert.equal(empty, undefined, "非数组输入没有候选");
});

test("normalizeQualityFanout: 缺省取默认值，非法值抛 TypeError", async () => {
  const { helpers } = setup();
  // 含字符串：调用方传错类型时也得在扇出换算前拦住。
  const badValues: unknown[] = [0, -1, 1.5, Number.NaN, "2"];
  for (const bad of badValues) {
    await assert.rejects(
      () => helpers.verify("x", { reviewers: bad as number }),
      TypeError,
      `${String(bad)} 应被拒绝`,
    );
  }
  const q = setup(() => ({ real: true }));
  assert.equal((await q.helpers.verify("x")).total, 2, "reviewers 缺省为 2");
  const j = await q.helpers.judgePanel(["a"]);
  assert.equal(j.judgments.length, 3, "judges 缺省为 3");
});

test("loopUntilDry: 去重、连续空轮停止、预算耗尽返回部分结果", async () => {
  const rounds: Array<unknown[]> = [[1, 2], [2, 3], [], [4], [], []];
  const seen: number[] = [];
  const { helpers } = setup();
  const all = await helpers.loopUntilDry({
    round: (i) => {
      seen.push(i);
      return rounds[i] ?? [];
    },
  });
  assert.deepEqual(all, [1, 2, 3, 4], "跨轮按 key 去重");
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5].slice(0, 6), "第 5、6 轮构成连续 2 次空轮后停止");

  const budget = await helpers.loopUntilDry({
    round: async (i) => {
      if (i === 0) return ["a"];
      throw new WorkflowError("budget", WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED, { recoverable: true });
    },
  });
  assert.deepEqual(budget, ["a"], "预算耗尽要返回部分结果而非抛出");

  await assert.rejects(
    () =>
      helpers.loopUntilDry({
        round: () => {
          throw new WorkflowError("boom", WorkflowErrorCode.AGENT_EXECUTION_ERROR, { recoverable: false });
        },
      }),
    WorkflowError,
    "非预算类错误必须照原样上抛",
  );

  const capped = await helpers.loopUntilDry({
    round: (i) => [i],
    key: (x) => String(x),
    maxRounds: 3,
  });
  assert.equal(capped.length, 3, "maxRounds 生效");
  await assert.rejects(() => helpers.loopUntilDry({} as never), TypeError, "缺 round 要报错");
});

test("retry: until 接受即返回，耗尽返回最后一次，逐次上报 control-attempt", async () => {
  const { helpers, events } = setup();
  let n = 0;
  const out = await helpers.retry(
    () => {
      n++;
      return n;
    },
    { attempts: 5, until: (r) => (r as number) >= 3 },
  );
  assert.equal(out, 3);
  assert.equal(n, 3);
  assert.deepEqual(
    events.map((e) => [e.helper, e.attempt, e.accepted]),
    [
      ["retry", 1, false],
      ["retry", 2, false],
      ["retry", 3, true],
    ],
  );

  let m = 0;
  const exhausted = await helpers.retry(
    () => {
      m++;
      return m;
    },
    { attempts: 2, until: () => false },
  );
  assert.equal(exhausted, 2, "尝试耗尽后交回最后一次结果，由调用方判断");
  assert.equal(m, 2, "不得多跑一次");
});

test("gate: 失败时把 feedback 喂给下一次，成功即早退", async () => {
  const { helpers, events } = setup();
  const feeds: Array<string | undefined> = [];
  const res = await helpers.gate(
    (feedback, attempt) => {
      feeds.push(feedback);
      // 传给 thunk 的 attempt 是 0 基下标，上报事件的 attempt 才是 1 基。
      return attempt === 0 ? "bad" : "good";
    },
    (value) => (value === "good" ? { ok: true } : { ok: false, feedback: `got ${String(value)}` }),
    { attempts: 3 },
  );
  assert.deepEqual(res, { ok: true, value: "good", attempts: 2 });
  assert.deepEqual(feeds, [undefined, "got bad"], "第 2 次尝试必须拿到上一次的 feedback");
  assert.equal(events.length, 2, "成功即早退，不再跑第 3 次");
  assert.deepEqual(
    events.map((e) => [e.helper, e.attempt, e.accepted]),
    [
      ["gate", 1, false],
      ["gate", 2, true],
    ],
    "事件里的 attempt 为 1 基",
  );

  const fail = await helpers.gate(() => "x", () => ({ ok: false, feedback: "nope" }), { attempts: 2 });
  assert.deepEqual(fail, { ok: false, value: "x", attempts: 2 });
});

test("throwIfAborted 在每个 helper 入口生效", async () => {
  const { helpers } = setup(() => ({}), {
    throwIfAborted: () => {
      throw new WorkflowError("aborted", WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
    },
  });
  await assert.rejects(() => helpers.verify("x"), WorkflowError);
  await assert.rejects(() => helpers.judgePanel(["a"]), WorkflowError);
  await assert.rejects(() => helpers.completenessCheck({}, []), WorkflowError);
});
