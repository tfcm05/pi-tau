/**
 * `workflow/quality.ts` — 脚本沙箱可用的**内置质量 helper**。
 *
 * 质量模式标准库：完全构建在 agent()/parallel() 之上的可复用、确定性辅助
 * （让 callSeq 排序保持稳定，恢复持续可用）；作为全局注入，脚本可直接组合。
 *
 * 六个 helper：verify / judgePanel / loopUntilDry / completenessCheck /
 * retry / gate，以及它们共用的扇出与候选归一化。「碰运行时状态」的出口收敛成
 * QualityHelperContext 五项能力（agent / parallel / 中止检查 / 容量检查 /
 * 事件上报），因此这层可以直接用假 agent 单测，不必启动脚本 VM。
 *
 * 每次 ctx.agent() 仍是真实 agent() 调用，走稳定 callSeq 记录，恢复安全。
 * retry/gate 无退避：vm 无计时器，延迟也无恢复价值；第 N+1 次尝试的哈希取决于
 * 第 N 次实时结果，重试/门链在恢复时缓存未命中级联（正确行为）。
 */
import { WorkflowErrorCode } from "../infra/runtime/errors.js";
import type { AgentOptions, WorkflowRuntimeEvent } from "./types.js";

/** `createQualityHelpers` 所需的宿主能力，由 runWorkflow 用闭包提供。 */
export interface QualityHelperContext {
  agent(prompt: string, opts?: AgentOptions): Promise<unknown>;
  parallel(thunks: Array<() => Promise<unknown>>): Promise<unknown[]>;
  /** 外部中止（options.signal）或本运行已判定失败时抛错。 */
  throwIfAborted(): void;
  /** 槽位不足时抛 AGENT_LIMIT_EXCEEDED；数量与实际扇出同源，不会各自换算。 */
  ensureAgentCapacity(slots?: number, helper?: string): void;
  emitRuntimeEvent(event: WorkflowRuntimeEvent): void;
}

/**
 * 校验并归一化 verify()/judgePanel() 的扇出数量：缺省时取默认值（reviewers 2、
 * judges 3），否则必须是 ≥1 的整数，不合规就抛 TypeError。容量检查与实际
 * 扇出共用这个返回值，不会各自换算而得出不同数字。
 */
export const normalizeQualityFanout = (value: unknown, fallback: number, optionName: string) => {
  const count = value === undefined ? fallback : value;
  if (typeof count !== "number" || !Number.isFinite(count) || !Number.isInteger(count) || count < 1) {
    throw new TypeError(`${optionName} must be a finite integer greater than or equal to 1`);
  }
  return count;
};

/**
 * 把 judgePanel() 的候选列表整理成 { attempt, index } 数组，供容量检查与评分
 * 共用。稀疏数组里的空洞视为「没有这个候选」，不占槽位；其余条目记下原始下标，
 * 评分并列时下标小的胜出（见下方选取最高分的比较）。
 */
export const normalizeJudgeCandidates = (attempts: unknown) => {
  if (!Array.isArray(attempts)) return [] as Array<{ attempt: unknown; index: number }>;
  const candidates: Array<{ attempt: unknown; index: number }> = [];
  for (let index = 0; index < attempts.length; index++) {
    if (Object.hasOwn(attempts, index)) candidates.push({ attempt: attempts[index], index });
  }
  return candidates;
};

// 有意的外部中止（pause/stop/Esc，经 options.signal）或此运行已
// 判定失败（shared.runFatalController——见其文档注释）时为真。本文件每个
// 中止检查都经过它，让两个来源在各处一致组合，而不是只有部分调用点
// 记得检查第二个。

/** 装配六个质量 helper；返回名与 `WorkflowRuntimeImplementations` 声明一致。 */
export function createQualityHelpers(ctx: QualityHelperContext) {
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
    const reviewerSlots = normalizeQualityFanout(opts.reviewers, 2, "verify() reviewers");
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
            ctx.agent(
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
    const judgeSlots = normalizeQualityFanout(opts.judges, 3, "judgePanel() judges");
    const candidates = normalizeJudgeCandidates(attempts);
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
                  ctx.agent(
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
    // 最高平均分，按输入索引稳定打破平局。
    let best = scored[0];
    for (const s of scored) if (s.score > best.score || (s.score === best.score && s.index < best.index)) best = s;
    ctx.emitRuntimeEvent({ type: "quality", stage: "end", helper: "judgePanel" });
    return best;
  };

  const loopUntilDry = async (opts: {
    round: (roundIndex: number) => Promise<unknown[]> | unknown[];
    key?: (item: unknown) => string;
    consecutiveEmpty?: number;
    maxRounds?: number;
  }) => {
    if (!opts || typeof opts.round !== "function")
      throw new TypeError("loopUntilDry requires { round: (i) => items[] }");
    const key = opts.key ?? ((x: unknown) => JSON.stringify(x));
    const consecutiveEmpty = Math.max(1, opts.consecutiveEmpty ?? 2);
    const maxRounds = opts.maxRounds ?? 50;
    const seen = new Set<string>();
    const all: unknown[] = [];
    let dry = 0;
    for (let r = 0; r < maxRounds && dry < consecutiveEmpty; r++) {
      let items: unknown[];
      try {
        items = (await opts.round(r)) ?? [];
      } catch (error) {
        // 预算 / agent 限制耗尽：返回部分结果而非中止。
        const code = (error as { code?: string })?.code;
        if (code === WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED || code === WorkflowErrorCode.AGENT_LIMIT_EXCEEDED) break;
        throw error;
      }
      const fresh = (Array.isArray(items) ? items : []).filter((x) => x != null && !seen.has(key(x)));
      if (!fresh.length) {
        dry++;
        continue;
      }
      dry = 0;
      for (const x of fresh) {
        seen.add(key(x));
        all.push(x);
      }
    }
    return all;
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
    const verdict = await ctx.agent(
      `Given the task and the results gathered so far, list what is still MISSING (modalities not covered, claims unverified, gaps). Be specific and concise.\n\nTask:\n${JSON.stringify(taskArgs)}\n\nResults so far:\n${JSON.stringify(results).slice(0, 4000)}`,
      { label: "completeness critic", schema: COMPLETENESS_SCHEMA },
    );
    ctx.emitRuntimeEvent({ type: "quality", stage: "end", helper: "completenessCheck" });
    return verdict;
  };

  // 带界重试 / 验证门的精简组合子。for 循环 + agent() 模式的语法糖，但每次
  // 尝试都是真实 agent() 调用，在稳定 callSeq 下自动记录（恢复安全）。无
  // 退避：vm 无计时器，延迟也无恢复价值。注意：第 N+1 次尝试的哈希取决于
  // 第 N 次实时结果，重试/门链在恢复时缓存未命中级联（正确行为）。
  const retry = async (
    thunk: (attempt: number) => Promise<unknown> | unknown,
    opts: { attempts?: number; until?: (r: unknown) => boolean } = {},
  ) => {
    const attempts = Math.max(1, opts.attempts ?? 3);
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      last = await thunk(i);
      const accepted = !opts.until || opts.until(last);
      ctx.emitRuntimeEvent({ type: "control-attempt", helper: "retry", attempt: i + 1, accepted });
      if (accepted) return last;
    }
    return last; // 尝试耗尽——返回最后一次结果（由调用方检查）
  };
  const gate = async (
    thunk: (feedback: string | undefined, attempt: number) => Promise<unknown> | unknown,
    validator: (r: unknown) => Promise<{ ok: boolean; feedback?: string }> | { ok: boolean; feedback?: string },
    opts: { attempts?: number } = {},
  ) => {
    const attempts = Math.max(1, opts.attempts ?? 3);
    let feedback: string | undefined;
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      last = await thunk(feedback, i);
      const verdict = await validator(last);
      const accepted = Boolean(verdict?.ok);
      ctx.emitRuntimeEvent({ type: "control-attempt", helper: "gate", attempt: i + 1, accepted });
      if (accepted) return { ok: true, value: last, attempts: i + 1 };
      feedback = verdict?.feedback; // 喂给下一次尝试
    }
    return { ok: false, value: last, attempts };
  };

  return { verify, judgePanel, loopUntilDry, completenessCheck, retry, gate };
}
