/**
 * 一次尝试该用哪个子会话。
 *
 * 背景：暂停一个 agent 会中止它在途的尝试，但**不会**丢弃它的子会话——会话身份在首个
 * prompt 之前就已知并持久化（见 execute.ts 的 onAgentSession，注释「使紧随其后的暂停或
 * 进程失败仍留下子会话链接」）。恢复时却新建会话，就等于把上一次的上下文扔掉重做，
 * 这正是「暂停/恢复不配套」的观感来源。
 *
 * 判定顺序（先到先用）：
 * 1. `promptOverride`：用户显式「改写提问后重跑该步」。提问被换掉了，续跑提示会与新提问
 *    打架，所以只分叉、不加提示。
 * 2. `continueAfterInterruption` + 有持久化会话：上一次尝试是被控制通道或进程中断打断的，
 *    从会话末尾分叉并追加续跑提示。
 * 3. 都没有：全新会话（与既有行为一致，错误重试不继承上一次的上下文，避免半成品状态被
 *    当成既有进度）。
 */

export interface AttemptForkTarget {
  sessionFile: string;
  branchEntryId?: string;
  sessionId?: string;
}

export interface AttemptForkInput {
  /** 来自 `promptOverride` 的显式分叉目标。 */
  promptOverride?: AttemptForkTarget | undefined;
  /** 该调用上一次尝试留下的子会话（内存或持久化记录）。 */
  priorSession?: { sessionId?: string; sessionFile?: string } | undefined;
  /** 上一次尝试是被中断的（暂停 / 运行暂停 / 进程中断后恢复），而不是普通错误重试。 */
  continueAfterInterruption: boolean;
}

export type AttemptForkReason = "override" | "continue" | "fresh";

export interface AttemptForkDecision {
  fork?: AttemptForkTarget;
  reason: AttemptForkReason;
}

/** 续跑提示。语气刻意保持「继续」而不是「重做」，并要求已完成时直接收尾。 */
export const CONTINUATION_NOTE =
  "（续跑：上一次执行在完成前被打断，以上是你的遗留上下文。从未完成处继续，不要重做已完成的步骤；若其实已全部完成，直接给出最终结果。）";

/** 解析本次尝试的分叉决策。纯函数：不读盘、不看全局状态，便于单测锁定语义。 */
export function resolveAttemptContinuation(input: AttemptForkInput): AttemptForkDecision {
  if (input.promptOverride) return { fork: input.promptOverride, reason: "override" };
  const sessionFile = input.priorSession?.sessionFile;
  if (input.continueAfterInterruption && typeof sessionFile === "string" && sessionFile.length > 0) {
    return { fork: { sessionFile }, reason: "continue" };
  }
  return { reason: "fresh" };
}

/** 给续跑尝试用的提问：原文 + 续跑提示。原文不改，避免转述丢失细节。 */
export function withContinuationNote(prompt: string): string {
  return `${prompt}\n\n${CONTINUATION_NOTE}`;
}
