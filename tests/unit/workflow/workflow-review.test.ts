/**
 * 内置 RPC 复核 helper 冒烟测试：verify / judgePanel / completenessCheck。
 *
 * 这层唯一的外部依赖是 ReviewHelperContext 的五项能力，所以可以用假 agent
 * 直接验证语义，不必启动脚本 VM。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import { type ReviewHelperContext, createReviewHelpers } from "../../../src/workflow/dispatch/review.js";
import { WorkflowError, WorkflowErrorCode } from "../../../src/workflow/infra/runtime/errors.js";

/** 建一个可控宿主：记录事件、容量申请与 agent 收到的 prompt。 */
function setup(
  agentImpl: (prompt: string) => unknown = () => ({}),
  overrides: Partial<ReviewHelperContext> = {},
) {
  const events: Array<Record<string, unknown>> = [];
  const capacities: number[] = [];
  const prompts: string[] = [];
  const ctx: ReviewHelperContext = {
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
  return { helpers: createReviewHelpers(ctx), events, capacities, prompts };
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

  // 没有候选时直接报错，而不是返回 undefined 让调用方在下一行炸在更远的地方。
  await assert.rejects(
    () => setup(() => ({ score: 1 })).helpers.judgePanel([]),
    /needs at least one candidate/,
    "空候选应报错",
  );
  // 非数组输入同样归为「没有候选」（签名上应传 unknown[]，此处故意越过类型验证行为）。
  await assert.rejects(
    () => setup(() => ({ score: 1 })).helpers.judgePanel("不是数组" as unknown as unknown[]),
    /needs at least one candidate/,
  );
});

test("normalizeReviewFanout: 缺省取默认值，非法值抛 TypeError", async () => {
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

test("throwIfAborted 在每个 helper 入口生效", async () => {
  const { helpers } = setup(() => ({}), {
    throwIfAborted: () => {
      throw new WorkflowError("aborted", WorkflowErrorCode.WORKFLOW_ABORTED);
    },
  });
  await assert.rejects(() => helpers.verify("x"), WorkflowError);
  await assert.rejects(() => helpers.judgePanel(["a"]), WorkflowError);
  await assert.rejects(() => helpers.completenessCheck({}, []), WorkflowError);
});
