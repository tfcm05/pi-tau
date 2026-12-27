import type { CallFact, PersistedCallFact } from "../infra/persistence/call-facts.js";
import type { CommittedCheckpoint } from "../infra/persistence/checkpoint.js";
import { validBranch, type BranchBaseline } from "../infra/persistence/branch.js";
import { coversCall, historyCut, isInvalidated, type Invalidation, type ReplayCut } from "../infra/persistence/invalidation.js";
import { executionSeqOf, type PersistedRunState } from "../infra/persistence/run.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { buildMaxIndexByRunId, collectKnownRunIds, resolveForceLiveFrom, type ForceLiveFromInput } from "../dispatch/force-live.js";
import { recoveryConfirmationRequired, requireLiveAdmission } from "../dispatch/live-admission.js";
export { recoveryConfirmationRequired };

type Admission = Extract<CallFact, { kind: "accepted" }>;
const key = (frame: string, index: number) => `${frame}:${index}`;


/** 一份冻结的已提交视图：既用于解析重放切点，也用于把住派发准入。 */
export function recoveryHistory(state: PersistedRunState, candidates: readonly CommittedCheckpoint[]) {
  const root = state.runId;
  const byExecutionSeq = executionSeqOf(state) + 1;
  const facts = state.callFacts ?? [];
  const admitted = new Map<string, Admission & { executionSeq: number }>();
  const invalid = () => new WorkflowError(`invalid committed call history: ${root}`, WorkflowErrorCode.CHECKPOINT_UNAVAILABLE);
  if (state.callFacts !== undefined && !Array.isArray(state.callFacts)) throw invalid();
  if (state.callFacts === undefined && (state.executionSeq === undefined || state.agents.length > 0)) throw invalid();
  const branch = state.branch;
  if (branch !== undefined && !validBranch(branch, root)) throw invalid();
  let seq = -1;
  const starts = new Set<string>();
  const gateStarts = new Set<string>();
  const closed = new Set<string>();
  const observedAdmission = new Map<string, Admission>();
  const undispatched = new Set<string>();
  const attemptKey = (row: { frameId: string; callIndex: number; executionSeq: number; attemptSeq: number }) =>
    `${row.executionSeq}:${key(row.frameId, row.callIndex)}:${row.attemptSeq}`;
  for (const row of facts) {
    if (!row || !Number.isSafeInteger(row.executionSeq) || row.executionSeq < Math.max(0, seq) || row.executionSeq >= byExecutionSeq ||
        !Number.isSafeInteger(row.callIndex) || row.callIndex < 0 || typeof row.frameId !== "string" ||
        (row.frameId !== root && !row.frameId.startsWith(`${root}-nested`))) throw invalid();
    seq = row.executionSeq;
    const id = key(row.frameId, row.callIndex);
    if (row.kind === "accepted") {
      if (admitted.get(id)?.executionSeq === seq || typeof row.hash !== "string" || !["serial", "root"].includes(row.replayUnit)) throw invalid();
      if (row.phase !== undefined && (typeof row.phase !== "string" || !row.phase) ||
          row.fanout !== undefined && (!Number.isSafeInteger(row.fanout) || row.fanout < 1)) throw invalid();
      if (row.receipts !== undefined && row.receipts !== 1) throw invalid();
      admitted.set(id, row);
      observedAdmission.set(`${seq}:${id}`, row);
    } else {
      const admission = admitted.get(id);
      if (!["worktree-started", "attempt-started", "host-gate-started", "attempt-not-dispatched", "attempt-settled", "host-gate-settled"].includes(row.kind) || admission?.executionSeq !== seq) throw invalid();
      if (admission.receipts !== 1) {
        // 历史标记可能使用从 0 编号的 attempt。它们仍算作可能已发生的副作用，
        // 但无法事后据此取得 v3 的「已结算 / 未派发」认定。
        if (row.kind === "attempt-not-dispatched" || row.kind === "attempt-settled" || row.kind === "host-gate-settled") throw invalid();
        continue;
      }
      if (row.kind === "attempt-started" || row.kind === "attempt-not-dispatched" || row.kind === "attempt-settled") {
        if (!Number.isSafeInteger(row.attemptSeq) || row.attemptSeq < 1) throw invalid();
        const attempt = attemptKey(row);
        if (row.kind === "attempt-started") {
          if (starts.has(attempt)) throw invalid();
          starts.add(attempt);
        } else {
          if (!starts.has(attempt) || undispatched.has(attempt) || closed.has(attempt)) throw invalid();
          if (row.kind === "attempt-not-dispatched") undispatched.add(attempt);
          else closed.add(attempt);
        }
      } else if (row.kind === "host-gate-started" || row.kind === "host-gate-settled") {
        if (row.replay !== true &&
            (!Number.isSafeInteger(row.attemptSeq) || !starts.has(attemptKey({ ...row, attemptSeq: row.attemptSeq! }))))
          throw invalid();
        const gate = `gate:${seq}:${id}:${row.attemptSeq ?? "replay"}`;
        if (row.kind === "host-gate-started") {
          if (gateStarts.has(gate)) throw invalid();
          gateStarts.add(gate);
        } else {
          if (!gateStarts.has(gate) || closed.has(gate)) throw invalid();
          closed.add(gate);
        }
      }
    }
  }
  const complex = historyCut(root, facts, root, 1).kind === "root";
  const covers = (cut: ReplayCut, row: { runId: string; index: number }) => coversCall(cut, root, row.runId, row.index);
  const coversFact = (cut: ReplayCut, row: PersistedCallFact) => coversCall(cut, root, row.frameId, row.callIndex);
  const historicalStarts = facts.filter((fact) => fact.kind === "worktree-started" || fact.kind === "host-gate-started" ||
    fact.kind === "attempt-started" && !undispatched.has(attemptKey(fact)));
  const hasUnreconciledDispatch = (cut: ReplayCut) => historicalStarts.some((row) => {
    const id = key(row.frameId, row.callIndex);
    if (!coversFact(cut, row) || observedAdmission.get(`${row.executionSeq}:${id}`)?.receipts !== 1) return false;
    if (row.kind === "attempt-started") return !closed.has(attemptKey(row));
    if (row.kind === "host-gate-started") return !closed.has(`gate:${row.executionSeq}:${id}:${row.attemptSeq ?? "replay"}`);
    return false;
  });
  const decisions = state.invalidations ?? [];
  const previousSuccesses = state.checkpoints ?? [];
  const hasEffects = (cut: ReplayCut) => historicalStarts.some((fact) => coversFact(cut, fact)) || previousSuccesses.some((row) => covers(cut, row)) ||
    !!branch?.effects && (cut.kind === "root" || branch.effects.kind === "root" || branch.effects.last >= cut.fromIndex);
  const describe = (cut: ReplayCut) => cut.kind === "root" ? "整个根帧（含其并发调用与嵌套帧）" : `根帧从调用 ${cut.fromIndex} 起的后缀`;

  function targetCut(input: ForceLiveFromInput): ReplayCut {
    const positions = [...admitted.values()].map((row) => ({ runId: row.frameId, index: row.callIndex }));
    if (branch) positions.push(...branch.prefix.map((row) => ({ runId: root, index: row.index })));
    const target = resolveForceLiveFrom(input, {
      topRunId: root, knownRunIds: collectKnownRunIds(root, positions), maxIndexByRunId: buildMaxIndexByRunId(root, positions),
    });
    if (!admitted.has(key(target.forceLiveFromRunId, target.forceLiveFromIndex)) &&
        !(branch && target.forceLiveFromRunId === root && target.forceLiveFromIndex < branch.cut)) throw new Error("forceLiveFrom target was never admitted");
    return historyCut(root, facts, target.forceLiveFromRunId, target.forceLiveFromIndex);
  }

  /** 只适用于直接的同步 fan-out：已准入的轨迹必须原样未变，且空洞处不得存在未经确认的副作用。 */
  function phaseContinuation() {
    if (branch) return;
    const keep = new Map<string, CommittedCheckpoint>();
    const frontier = [...admitted.values()].filter((row) => !isInvalidated({
      runId: row.frameId, index: row.callIndex, executionSeq: row.executionSeq,
    }, root, decisions)).sort((a, b) => a.callIndex - b.callIndex);
    if (!frontier.length || frontier.some((row, index) => row.frameId !== root || row.callIndex !== index ||
        row.receipts !== 1 || (row.replayUnit !== "serial" && row.fanout === undefined))) return;
    const byId = new Map(candidates.map((row) => [key(row.runId, row.index), row]));
    const expected = new Map(frontier.map((row) => [key(row.frameId, row.callIndex), row]));
    const affected = new Set<string>();
    let missing: Admission | undefined;
    for (const row of frontier) {
      const id = key(row.frameId, row.callIndex);
      const cached = byId.get(id);
      if (cached && (cached.hash !== row.hash || !cached.replayable || cached.hostGate ||
          row.fanout !== undefined && (Object.keys(cached.storeBefore).length || Object.keys(cached.storeDelta).length))) return;
      if (missing && (!missing.fanout || row.fanout !== missing.fanout || row.phase !== missing.phase)) return;
      if (cached) keep.set(id, cached);
      else {
        if (historicalStarts.some((effect) => key(effect.frameId, effect.callIndex) === id)) return;
        missing ??= row;
        affected.add(id);
      }
    }
    if (!missing) return;
    return { keep, expected, affected, window: missing.fanout };
  }

  function phaseView(continuation: NonNullable<ReturnType<typeof phaseContinuation>>) {
    const { keep, expected, affected, window } = continuation;
    const entered = new Set<string>();
    let release!: () => void;
    let fail!: (error: unknown) => void;
    const verified = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    void verified.catch(() => {});
    const unavailable = (id: string) => {
      const error = new WorkflowError(`${root}: 无法核验阶段恢复位置 ${id}；未扩大重做范围。`, WorkflowErrorCode.CHECKPOINT_UNAVAILABLE);
      fail(error);
      return error;
    };
    return {
      journal: keep,
      phaseScoped: true,
      onReplayDecision(call: Admission, replay: boolean): void | Promise<void> {
        const id = key(call.frameId, call.callIndex);
        const previous = expected.get(id);
        if (!previous) {
          if (entered.size !== expected.size || window !== undefined && call.fanout === window) throw unavailable(id);
          return;
        }
        if (entered.has(id) || previous.hash !== call.hash || previous.phase !== call.phase ||
            previous.fanout !== call.fanout || previous.replayUnit !== call.replayUnit || replay !== keep.has(id))
          throw unavailable(id);
        entered.add(id);
        // 在启动任何缺失的兄弟调用之前，先核验旧的同步派发窗口。
        if (window === undefined && entered.size === expected.size) release();
        if (replay) return;
        if (!affected.has(id)) throw unavailable(id);
        return verified;
      },
      onFanoutClosed(id: number) {
        if (window !== id) return;
        // 缺失的兄弟调用无法在同步窗口关闭后再登记。
        // 绝不能让其它兄弟调用无限等待一个根本不存在的回执。
        if (entered.size !== expected.size) unavailable("并发窗口缺失调用");
        else release();
      },
      beforeReplayGate(call: Admission) { throw unavailable(key(call.frameId, call.callIndex)); },
      finishReplay() {
        if (entered.size < expected.size) throw unavailable("历史未全部核验");
      },
    };
  }

  function view(liveCut: ReplayCut | undefined, commit: (decision: Invalidation) => void, initialBranch = false) {
    const entered = new Set<string>();
    const replayed: Admission[] = [];
    const journal = new Map<string, CommittedCheckpoint>();
    const activeImports = branch?.prefix.filter((row) => !decisions.some(({ cut }) => covers(cut, { runId: root, index: row.index }))) ?? [];
    if (!complex) {
      for (const row of activeImports) if (!liveCut || !covers(liveCut, { runId: root, index: row.index })) journal.set(key(root, row.index), row);
      for (const row of candidates) if (!liveCut || !covers(liveCut, row)) journal.set(key(row.runId, row.index), row);
    }
    const missingPrefix = new Set(initialBranch ? activeImports.map((row) => key(root, row.index)) : []);
    return {
      journal,
      phaseScoped: undefined,
      onReplayDecision(call: Admission, replay: boolean) {
        const id = key(call.frameId, call.callIndex);
        entered.add(id);
        if (replay) {
          if (journal.get(id)?.hash !== call.hash) throw invalid();
          missingPrefix.delete(id);
          replayed.push(call);
          return;
        }
        if (missingPrefix.size > 0) throw recoveryConfirmationRequired(`${root}: 无法重放固定的分支前缀，未派发实时调用。`, missingPrefix.values().next().value);
        const cut = call.replayUnit === "root" ? { kind: "root" } as const : historyCut(root, facts, call.frameId, call.callIndex);
        const confirmed = liveCut && (liveCut.kind === "root" || cut.kind === "suffix" && cut.fromIndex >= liveCut.fromIndex);
        if (hasUnreconciledDispatch(cut))
          throw new WorkflowError(`${root}: ${id} 的执行回执尚未核实；没有重做。`, WorkflowErrorCode.CHECKPOINT_UNAVAILABLE);
        requireLiveAdmission({
          mayHaveStarted: hasEffects(cut), confirmed,
          callId: id,
          describe: `${root}: 无法重放 ${id}；${describe(cut)}包含可能已开始的外部工作，请先确认重跑范围。`,
        });
      },
      beforeReplayGate(call: Admission) {
        requireLiveAdmission({
          mayHaveStarted: journal.get(key(call.frameId, call.callIndex))?.hostGate !== undefined ||
            historicalStarts.some((row) => row.kind === "host-gate-started" && row.frameId === call.frameId && row.callIndex === call.callIndex),
          callId: key(call.frameId, call.callIndex),
          describe: `${root}: 重放仍需再次运行外部 Host Gate；请先确认重跑该范围。`,
        });
      },
      finishReplay() {
        if (missingPrefix.size > 0) throw recoveryConfirmationRequired(`${root}: 未走完固定的分支前缀。`, missingPrefix.values().next().value);
        const remaining = [...admitted.values()].map((row) => ({ runId: row.frameId, index: row.callIndex, executionSeq: row.executionSeq }))
          .filter((row) => !isInvalidated(row, root, decisions))
          .concat(activeImports.map((row) => ({ runId: root, index: row.index, executionSeq: -1 })))
          .filter((row) => (!liveCut || !covers(liveCut, row)) && !entered.has(key(row.runId, row.index)));
        if (remaining.length === 0) return;
        const first = remaining.reduce((a, b) => a.index < b.index ? a : b);
        const cut = historyCut(root, facts, first.runId, first.index);
        if (replayed.some((call) => coversCall(cut, root, call.frameId, call.callIndex))) {
          throw recoveryConfirmationRequired(`${root}: 无法安全封存未进入的历史尾部，请从更早的边界确认重跑。`, key(first.runId, first.index));
        }
        commit({ reason: "shorter-trace", cut, byExecutionSeq });
      },
    };
  }
  /** 只在串行前缀连续且已证实时才使用；否则保守地回退到整个根帧。 */
  function continuationCut(): ReplayCut {
    if (complex || branch) return { kind: "root" };
    const indices = new Set(candidates.filter((row) => row.runId === root && row.replayable).map((row) => row.index));
    let next = 0;
    while (indices.has(next)) next++;
    return next === 0 ? { kind: "root" } : { kind: "suffix", fromIndex: next };
  }

  function branchBaseline(cut: ReplayCut): BranchBaseline {
    if (branch && cut.kind !== "root") throw recoveryConfirmationRequired("暂不支持再次导入已有分支的前缀");
    const index = cut.kind === "root" ? 0 : cut.fromIndex;
    const prefix = candidates.filter((row) => row.runId === root && row.index < index).sort((a, b) => a.index - b.index);
    let last = -1;
    for (const row of historicalStarts) last = Math.max(last, row.callIndex);
    for (const row of previousSuccesses) last = Math.max(last, row.index);
    const baseline: BranchBaseline = {
      sourceRunId: root, sourceExecutionSeq: executionSeqOf(state), cut: index, prefix,
      effects: branch?.effects ? { kind: "root" } : last < 0 ? null : complex ? { kind: "root" } : { kind: "serial", last },
    };
    if (!validBranch(baseline, "")) throw new WorkflowError(`${root}: 没有可核验的完整分支前缀`, WorkflowErrorCode.CHECKPOINT_UNAVAILABLE);
    return baseline;
  }
  return { targetCut, hasEffects, hasUnreconciledDispatch, describe, view, branchBaseline, continuationCut, phaseContinuation, phaseView };
}

type History = ReturnType<typeof recoveryHistory>;
export type RecoveryView = ReturnType<History["view"]> | ReturnType<History["phaseView"]>;
