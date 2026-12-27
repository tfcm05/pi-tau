/** 一次子代理尝试或一个逻辑 agent 调用的 token 与费用用量。 */
export interface AgentUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
  /**
   * 为真时这些数字来自字符启发式而非提供商上报——**不是测量值**。
   * 该标记会经 sumAgentUsage 传播进运行合计，使持久化与展示不会把估算值呈现为已计量的
   * 事实。渲染时统一加 "~" 前缀。
   */
  estimated?: boolean;
  /** 部分或全部提供商用量不可核验；保留已知数字，但不把它们当作完整账单。 */
  incomplete?: boolean;
}

/**
 * 运行级 token 用量汇总，是快照与持久化共用的具名类型：持久化时直传，结构由编译器担保，
 * 新增字段不会静默漏到磁盘上。
 *
 * `workflow/types.ts` 中两个内联形状刻意不并入这里：它们的 `cost` 是必填字段，表示
 * 「工作流已经跑完、费用已算出」的结果契约；此处是「可能尚未跑完」的进度与持久化契约。
 */
export interface RunTokenUsage {
  input: number;
  output: number;
  total: number;
  cost?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** 合计中含字符启发式估算（见 AgentUsage.estimated）——展示需加 "~" 前缀。 */
  estimated?: boolean;
  incomplete?: boolean;
}

/** 创建一个独立的、各项为零的 agent 用量记录。 */
export function createEmptyAgentUsage(): AgentUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

/** 累加多条 agent 用量记录，不修改任何输入。 */
export function sumAgentUsage(...records: AgentUsage[]): AgentUsage {
  const total = createEmptyAgentUsage();
  for (const usage of records) {
    total.input += usage.input;
    total.output += usage.output;
    total.cacheRead += usage.cacheRead;
    total.cacheWrite += usage.cacheWrite;
    total.total += usage.total;
    total.cost += usage.cost;
    if (usage.estimated) total.estimated = true;
    if (usage.incomplete) total.incomplete = true;
  }
  return total;
}

/** 展示用的累计用量，外加用量被提交时的精确增量。 */
interface AgentCallUsageUpdate {
  tokenUsage: AgentUsage;
  committedUsage?: AgentUsage;
}

/** 一个逻辑 agent 调用（含重试）结算后的累计用量。 */
interface AgentUsageCommit {
  tokens: number;
  tokenUsage?: AgentUsage;
}

/**
 * 跟踪一个逻辑 agent 调用在多次重试之间的暂估用量与已提交用量。
 * 新 attempt 开始会关闭旧的 attempt，使其迟到的回调被忽略。
 */
export function createAgentCallUsageTracker(onUpdate: (update: AgentCallUsageUpdate) => void) {
  let committedCallUsage = createEmptyAgentUsage();
  let activeAttempt = 0;

  return {
    startAttempt(onCommit?: (usage: AgentUsage) => void) {
      const attemptId = ++activeAttempt;
      let attemptUsage = createEmptyAgentUsage();
      let terminalUsage: AgentUsage | undefined;
      let closed = false;
      let committed: AgentUsageCommit | undefined;
      const isOpen = () => !closed && attemptId === activeAttempt;
      const emitProgress = () => {
        onUpdate({ tokenUsage: sumAgentUsage(committedCallUsage, attemptUsage) });
      };
      const commitUsage = (usage: AgentUsage): AgentUsageCommit => {
        if (!isOpen()) {
          return committed ?? { tokens: 0 };
        }
        closed = true;
        onCommit?.(usage);
        committedCallUsage = sumAgentUsage(committedCallUsage, usage);
        onUpdate({ tokenUsage: committedCallUsage, committedUsage: usage });
        return committed = { tokens: committedCallUsage.total, tokenUsage: committedCallUsage };
      };

      return {
        reportProgress(usage: AgentUsage) {
          if (!isOpen() || agentUsageEquals(attemptUsage, usage)) {
            return;
          }
          attemptUsage = usage;
          emitProgress();
        },
        reportTerminal(usage: AgentUsage) {
          if (!isOpen()) {
            return;
          }
          terminalUsage = usage;
          if (!agentUsageEquals(attemptUsage, usage)) {
            attemptUsage = usage;
            emitProgress();
          }
        },
        /**
         * 提交一次尝试的用量。`fallbackTotal` 是惰性回调：它需要 JSON.stringify 整个
         * prompt 与 result，而只有在提供商确实没有上报用量时才会调用。
         * 不得不估算时才需要付这个代价（见下方 estimated 标注）。
         */
        commitWithFallback(fallbackTotal: () => number) {
          if (!isOpen()) return committed ?? { tokens: 0 };
          if (terminalUsage && (terminalUsage.total > 0 || terminalUsage.cost > 0)) {
            return commitUsage(terminalUsage);
          }
          // 提供商从未上报用量（缺失的上报也可能表现为全零的 SDK 统计）：此时按字符启发式
          // 算出一个总数并标记 estimated。该标记要一路穿过持久化与展示，绝不能把估算值当作
          // 测量值呈现。
          return commitUsage({ ...createEmptyAgentUsage(), total: Math.max(0, fallbackTotal()), estimated: true, incomplete: true });
        },
        commitTerminalUsage() {
          return commitUsage(terminalUsage ?? { ...createEmptyAgentUsage(), incomplete: true });
        },
      };
    },
  };
}

/** 判断两条完整 agent 用量记录的值是否完全相同。 */
export function agentUsageEquals(left: AgentUsage, right: AgentUsage): boolean {
  return (
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite &&
    left.total === right.total &&
    left.cost === right.cost &&
    // 标记属于值的一部分：即使数字相同，用精确值替换估算值时也必须发出一次更新，否则过期
    // 的标记永远无法清除。
    !left.estimated === !right.estimated && !left.incomplete === !right.incomplete
  );
}
/**
 * 来自用量细分和/或标量估计的、可展示的新增/缓存数字。token 管线有
 * 两个不一定一致的来源：提供商报告的细分（input/output/cacheRead/
 * cacheWrite），与持续累积的标量估计（运行级 `total`、按代理 `tokens`），
 * 后者即使提供商不报告也在累加。两条规则：
 * - `fresh` 计入 input+output+cacheWrite：缓存写入属首次摄取，按全价
 *   （或溢价）计费，隐藏它们会低估真实花费，只有 cacheRead 作为廉价
 *   复用单独展示。
 * - `fresh` 永不低于估计值扣除缓存读后的余量，因此仅按估计的提供商、
 *   仅计费的提供商（计费但 token 计数为零）以及混合运行，都能得到
 *   非零的真实计数，而非虚假的 “0 tok”。
 */
export function tokenFigures(
  usage: Partial<AgentUsage> | undefined,
  scalarTokens?: number,
): { fresh: number; cacheRead: number; estimated: boolean; incomplete?: true } {
  const cacheRead = usage?.cacheRead ?? 0;
  const reported = (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheWrite ?? 0);
  const estimate = Math.max(scalarTokens ?? 0, usage?.total ?? 0);
  return { fresh: Math.max(reported, estimate - cacheRead), cacheRead, estimated: usage?.estimated === true,
    ...(usage?.incomplete ? { incomplete: true } : {}) };
}

/** 把一组 agent 汇总为新增量与缓存读总量，经由 {@link tokenFigures}。 */
export function aggregateAgentUsage(agents: ReadonlyArray<{ tokens?: number; tokenUsage?: AgentUsage }>): {
  fresh: number;
  cacheRead: number;
  estimated: boolean;
  incomplete?: true;
} {
  let fresh = 0;
  let cacheRead = 0;
  // 只要有一个 agent 的用量是估算值，合计即为估算值，按保守方式处理。
  let estimated = false;
  let incomplete = false;
  for (const a of agents) {
    const f = tokenFigures(a.tokenUsage, a.tokens);
    fresh += f.fresh;
    cacheRead += f.cacheRead;
    if (f.estimated) estimated = true;
    if (f.incomplete) incomplete = true;
  }
  return { fresh, cacheRead, estimated, ...(incomplete ? { incomplete: true } : {}) };
}
