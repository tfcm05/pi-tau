/**
 * 脚本沙箱可用的 LLM 复核辅助函数：verify、judgePanel、completenessCheck。
 *
 * 三者在契约里申报为 `RuntimeTransport.RPC`（见 contract/definition.ts）：worker 侧
 * 只有 `bridge.call` 桩，真实现必须在宿主。retry / gate / loopUntilDry 的参数是脚本
 * 函数，跨线程序列化不了，实现在 `script-worker.ts`；宿主曾有一份同样实现的副本，
 * 运行期从不到达，已删除。
 *
 * 每次 ctx.agent() 都是真实的 agent() 调用，按稳定 callSeq 记录，回放安全。
 */
import type { AgentOptions, WorkflowRuntimeEvent } from "../types.js";
import { isRunFatalError, WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

/** `createReviewHelpers` 所需的宿主能力，由 runWorkflow 用闭包提供。 */
export interface ReviewHelperContext {
  agent(prompt: string, opts?: AgentOptions): Promise<unknown>;
  parallel(thunks: Array<() => Promise<unknown>>): Promise<unknown[]>;
  /** 外部中止（options.signal）或本运行已被判定失败时抛出错误。 */
  throwIfAborted(): void;
  /** 槽位不足时抛出 AGENT_LIMIT_EXCEEDED。槽位数量与实际并发分发取自同一来源，不会各自换算。 */
  ensureAgentCapacity(slots?: number, helper?: string): void;
  emitRuntimeEvent(event: WorkflowRuntimeEvent): void;
  /** 被容忍的缺票在具名 barrier 上仍算未完成的工作。 */
  onMissingVote?(): void;
}

/**
 * 校验并归一化 verify() 与 judgePanel() 的并发数量。缺省时取默认值（reviewers 为 2、
 * judges 为 3），否则必须是大于等于 1 的整数，不合规时抛出 TypeError。容量检查与实际
 * 并发分发共用该返回值，不会各自换算得出不同数字。
 */
export const normalizeReviewFanout = (value: unknown, fallback: number, optionName: string) => {
  const count = value === undefined ? fallback : value;
  if (typeof count !== "number" || !Number.isFinite(count) || !Number.isInteger(count) || count < 1) {
    throw new TypeError(`${optionName} must be a finite integer greater than or equal to 1`);
  }
  return count;
};

/**
 * 把 judgePanel() 的候选列表整理为 { attempt, index } 数组，供容量检查与评分共用。
 * 稀疏数组中的空洞表示没有该候选，不占槽位；其余条目保留原始下标，评分并列时下标
 * 较小者胜出。
 */
export const normalizeJudgeCandidates = (attempts: unknown) => {
  if (!Array.isArray(attempts)) return [] as Array<{ attempt: unknown; index: number }>;
  const candidates: Array<{ attempt: unknown; index: number }> = [];
  for (let index = 0; index < attempts.length; index++) {
    if (Object.hasOwn(attempts, index)) candidates.push({ attempt: attempts[index], index });
  }
  return candidates;
};


/** 装配三个 RPC 复核辅助函数；返回名称与契约声明的 RPC 入口一致。 */
export function createReviewHelpers(ctx: ReviewHelperContext) {
  // 缺少局部评审票与运行故障不同：前者不计入票数，后者必须透传。
  const reviewVote = async (prompt: string, opts: AgentOptions) => {
    try {
      return await ctx.agent(prompt, opts);
    } catch (error) {
      ctx.throwIfAborted();
      if (!(error instanceof WorkflowError) || isRunFatalError(error) || error.code === WorkflowErrorCode.FANOUT_CANCELLED) throw error;
      ctx.onMissingVote?.();
      return null;
    }
  };
  const VERIFY_SCHEMA = {
    type: "object",
    properties: { real: { type: "boolean" }, reason: { type: "string" } },
    required: ["real"],
  };
  const verify = async (
    item: unknown,
    opts: { reviewers?: number; threshold?: number; lens?: string | string[] } = {},
  ) => {
    ctx.throwIfAborted();
    const reviewerSlots = normalizeReviewFanout(opts.reviewers, 2, "verify() reviewers");
    ctx.ensureAgentCapacity(reviewerSlots, "verify()");
    ctx.emitRuntimeEvent({ type: "quality", stage: "start", helper: "verify" });
    const threshold = opts.threshold ?? 0.5;
    const lenses = opts.lens ? (Array.isArray(opts.lens) ? opts.lens : [opts.lens]) : [];
    const claim = typeof item === "string" ? item : JSON.stringify(item);
    const votes = (
      await ctx.parallel(
        Array.from(
          { length: reviewerSlots },
          (_v, i) => () =>
            reviewVote(
              `Adversarially review whether the following is REAL/correct. Try to refute it; default to real=false if unsure.${lenses.length ? ` Focus lens: ${lenses[i % lenses.length]}.` : ""}\n\n${claim}`,
              { label: `verify ${i + 1}`, schema: VERIFY_SCHEMA },
            ),
        ),
      )
    ).filter(Boolean) as Array<{ real?: boolean; reason?: string }>;
    const realCount = votes.filter((v) => v?.real).length;
    const verdict = {
      real: votes.length > 0 && realCount / votes.length >= threshold,
      realCount,
      total: votes.length,
      votes,
    };
    ctx.emitRuntimeEvent({ type: "quality", stage: "end", helper: "verify" });
    return verdict;
  };

  const JUDGE_SCHEMA = {
    type: "object",
    properties: { score: { type: "number" }, reason: { type: "string" } },
    required: ["score"],
  };
  const judgePanel = async (attempts: unknown[], opts: { judges?: number; rubric?: string } = {}) => {
    ctx.throwIfAborted();
    const judgeSlots = normalizeReviewFanout(opts.judges, 3, "judgePanel() judges");
    const candidates = normalizeJudgeCandidates(attempts);
    // 空候选列表返回 undefined，调用方往往要等下一行 `best.attempt` 才炸，错误离现场很远。
    // 这里直接说清楚：judgePanel 没有可评判的对象。
    if (candidates.length === 0) {
      throw new TypeError("judgePanel() needs at least one candidate to judge");
    }
    ctx.ensureAgentCapacity(candidates.length * judgeSlots, "judgePanel()");
    ctx.emitRuntimeEvent({ type: "quality", stage: "start", helper: "judgePanel" });
    const rubric = opts.rubric ?? "overall quality and correctness";
    const scored = (
      await ctx.parallel(
        candidates.map(({ attempt: att, index }) => async () => {
          const text = typeof att === "string" ? att : JSON.stringify(att);
          const js = (
            await ctx.parallel(
              Array.from(
                { length: judgeSlots },
                (_v, j) => () =>
                   reviewVote(
                    `Score this candidate from 0 to 1 on: ${rubric}. Reply with the score.\n\nCandidate:\n${text}`,
                    {
                      label: `judge ${index + 1}.${j + 1}`,
                      schema: JUDGE_SCHEMA,
                    },
                  ),
              ),
            )
          ).filter(Boolean) as Array<{ score?: number }>;
          const score = js.length ? js.reduce((s, v) => s + (Number(v?.score) || 0), 0) / js.length : 0;
          return { index, attempt: att, score, judgments: js };
        }),
      )
    ).filter(Boolean) as Array<{ index: number; attempt: unknown; score: number; judgments: unknown[] }>;
    // 取平均分最高者；并列时下标较小者胜出，结果因此稳定。
    let best = scored[0];
    for (const s of scored) if (s.score > best.score || (s.score === best.score && s.index < best.index)) best = s;
    ctx.emitRuntimeEvent({ type: "quality", stage: "end", helper: "judgePanel" });
    return best;
  };

  const COMPLETENESS_SCHEMA = {
    type: "object",
    properties: { complete: { type: "boolean" }, missing: { type: "array", items: { type: "string" } } },
    required: ["complete"],
  };
  const completenessCheck = async (taskArgs: unknown, results: unknown) => {
    ctx.throwIfAborted();
    ctx.ensureAgentCapacity(1, "completenessCheck()");
    ctx.emitRuntimeEvent({ type: "quality", stage: "start", helper: "completenessCheck" });
     const verdict = await reviewVote(
      `Given the task and the results gathered so far, list what is still MISSING (modalities not covered, claims unverified, gaps). Be specific and concise.\n\nTask:\n${JSON.stringify(taskArgs)}\n\nResults so far:\n${JSON.stringify(results).slice(0, 4000)}`,
      { label: "completeness critic", schema: COMPLETENESS_SCHEMA },
    );
    ctx.emitRuntimeEvent({ type: "quality", stage: "end", helper: "completenessCheck" });
    return verdict;
  };

  return { verify, judgePanel, completenessCheck };
}
