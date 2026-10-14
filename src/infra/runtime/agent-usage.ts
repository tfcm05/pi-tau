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
   * 经 sumAgentUsage 传播进运行合计，使持久化与展示永远不会把估算
   * 呈现为已计量的事实。渲染时统一加 "~" 前缀。
   */
  estimated?: boolean;
}

/**
 * 运行级 token 用量汇总，快照与落盘共用的单源具名类型：落盘即直传，
 * 结构由编译器担保，新增字段不会静默地漏到磁盘上。
 * （`workflow/types.ts` 里那两个内联形状**故意不并进来**：它们的 `cost` 必填，是
 * “工作流跑完了、费用已算出”的结果契约；这里是“可能还没跑完”的进度/落盘契约。）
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
}

/** 创建一个独立的零值 agent 用量记录。 */
export function createEmptyAgentUsage(): AgentUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
}

/** 累加多条 agent 用量记录，不修改任一输入。 */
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
 * 跟踪一个逻辑 agent 调用跨重试的暂估与已提交用量。
 * 新 attempt 开始会关闭旧的 attempt，使其迟到的回调被忽略。
 */
export function createAgentCallUsageTracker(onUpdate: (update: AgentCallUsageUpdate) => void) {
  let committedCallUsage = createEmptyAgentUsage();
  let activeAttempt = 0;

  return {
    startAttempt() {
      const attemptId = ++activeAttempt;
      let attemptUsage = createEmptyAgentUsage();
      let terminalUsage: AgentUsage | undefined;
      let closed = false;
      const isOpen = () => !closed && attemptId === activeAttempt;
      const emitProgress = () => {
        onUpdate({ tokenUsage: sumAgentUsage(committedCallUsage, attemptUsage) });
      };
      const commitUsage = (usage: AgentUsage): AgentUsageCommit => {
        if (!isOpen()) {
          return { tokens: 0 };
        }
        closed = true;
        committedCallUsage = sumAgentUsage(committedCallUsage, usage);
        onUpdate({ tokenUsage: committedCallUsage, committedUsage: usage });
        return { tokens: committedCallUsage.total, tokenUsage: committedCallUsage };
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
         * 提交一次尝试的用量。`fallbackTotal` 是**惰性回调**：它要
         * JSON.stringify 整个 prompt(+result)，而只有当提供商确实没上报用量、
         * 不得不估算时才需要付这个代价（见下方 estimated 标注）。
         */
        commitWithFallback(fallbackTotal: () => number) {
          if (!isOpen()) return { tokens: 0 };
          if (terminalUsage && (terminalUsage.total > 0 || terminalUsage.cost > 0)) {
            return commitUsage(terminalUsage);
          }
          // 提供商从未上报用量（缺失的上报也可能表现为全零 SDK 统计）：由字符
          // 启发式拼出一个总数并**打上 estimated 标记**——这个标记要一路穿过持久化
          // 与展示，绝不能把估算当作测量值呈现。
          return commitUsage({ ...createEmptyAgentUsage(), total: Math.max(0, fallbackTotal()), estimated: true });
        },
        commitTerminalUsage() {
          if (!terminalUsage) {
            if (!isOpen()) {
              return { tokens: 0 };
            }
            closed = true;
            const displayedUsage = sumAgentUsage(committedCallUsage, attemptUsage);
            if (!agentUsageEquals(displayedUsage, committedCallUsage)) {
              onUpdate({ tokenUsage: committedCallUsage });
            }
            return { tokens: 0 };
          }
          return commitUsage(terminalUsage);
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
    // 标记是值的一部分：用精确数字（数字相同）替换估算值也必须发出一次更新，
    // 否则过期的标记永远清不掉。
    !left.estimated === !right.estimated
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
): { fresh: number; cacheRead: number; estimated: boolean } {
  const cacheRead = usage?.cacheRead ?? 0;
  const reported = (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheWrite ?? 0);
  const estimate = Math.max(scalarTokens ?? 0, usage?.total ?? 0);
  return { fresh: Math.max(reported, estimate - cacheRead), cacheRead, estimated: usage?.estimated === true };
}

/** 将一组代理汇总为新增 vs 缓存读总量，经由 {@link tokenFigures}。 */
export function aggregateAgentUsage(agents: ReadonlyArray<{ tokens?: number; tokenUsage?: AgentUsage }>): {
  fresh: number;
  cacheRead: number;
  estimated: boolean;
} {
  let fresh = 0;
  let cacheRead = 0;
  // 只要任一 agent 是估算的，合计就是估算的——保守优先。
  let estimated = false;
  for (const a of agents) {
    const f = tokenFigures(a.tokenUsage, a.tokens);
    fresh += f.fresh;
    cacheRead += f.cacheRead;
    if (f.estimated) estimated = true;
  }
  return { fresh, cacheRead, estimated };
}
