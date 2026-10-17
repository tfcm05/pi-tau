/**
 * 从指定点强制 live：解析 callId / checkpointId / 顶层 callIndex →
 * (forceLiveFromRunId, forceLiveFromIndex)。与 resumeMode 正交；不改 hash。
 * 合同：设计 v1.1；未结算 HITL 一律拒绝 forceLive；H2 解析期无 journal 窗元数据时不硬拒。
 */

export type ForceLiveFromInput = {
  callId?: string;
  checkpointId?: string;
  callIndex?: number;
};

export type ResolvedForceLive = {
  forceLiveFromRunId: string;
  forceLiveFromIndex: number;
  source: "callId" | "checkpointId" | "callIndex";
};

export type CheckpointCallSite = {
  runId: string;
  callIndex: number;
};

export type ResolveForceLiveContext = {
  topRunId: string;
  knownRunIds: ReadonlySet<string>;
  /** targetRunId → 该帧 journal 中最大 index；无条目则不在 map 中 */
  maxIndexByRunId: ReadonlyMap<string, number>;
  checkpointSites: ReadonlyMap<string, CheckpointCallSite>;
  /** 盘上 checkpoint 是否未结算（waiting | resuming） */
  hasUnsettledCheckpoint: boolean;
};

/** 按最后一个 `:` 分割（runId 字母表不含 `:`）。 */
export function parseCallId(callId: string): { runId: string; callIndex: number } | undefined {
  if (typeof callId !== "string" || callId.length === 0) return undefined;
  const lastColon = callId.lastIndexOf(":");
  if (lastColon <= 0 || lastColon === callId.length - 1) return undefined;
  const runId = callId.slice(0, lastColon);
  const suffix = callId.slice(lastColon + 1);
  if (!/^\d+$/.test(suffix)) return undefined;
  const callIndex = Number(suffix);
  if (!Number.isInteger(callIndex) || callIndex < 0 || !Number.isFinite(callIndex)) return undefined;
  return { runId, callIndex };
}

export function countForceLiveKeys(input: ForceLiveFromInput | undefined): number {
  if (!input || typeof input !== "object") return 0;
  let n = 0;
  if (input.callId !== undefined) n++;
  if (input.checkpointId !== undefined) n++;
  if (input.callIndex !== undefined) n++;
  return n;
}

/** journal 条目 → 每 runId 最大 index。 */
export function buildMaxIndexByRunId(
  topRunId: string,
  journal: readonly { index: number; runId?: string }[],
): Map<string, number> {
  const max = new Map<string, number>();
  for (const entry of journal) {
    const rid = entry.runId ?? topRunId;
    const prev = max.get(rid);
    if (prev === undefined || entry.index > prev) max.set(rid, entry.index);
  }
  return max;
}

export function collectKnownRunIds(
  topRunId: string,
  journal: readonly { runId?: string }[],
): Set<string> {
  const ids = new Set<string>([topRunId]);
  for (const entry of journal) {
    if (typeof entry.runId === "string" && entry.runId.length > 0) ids.add(entry.runId);
  }
  return ids;
}

function assertInBounds(runId: string, F: number, maxIndexByRunId: ReadonlyMap<string, number>): void {
  const maxObs = maxIndexByRunId.get(runId);
  // 无条目 ⇒ maxObserved = -1 ⇒ 全拒（H1 / N5）
  if (maxObs === undefined) {
    throw new Error(
      `forceLiveFrom: run ${JSON.stringify(runId)} has no journal entries to rerun from`,
    );
  }
  if (F < 0 || F > maxObs) {
    throw new Error(
      `forceLiveFrom index ${F} out of range for ${JSON.stringify(runId)} (maxObservedIndex=${maxObs})`,
    );
  }
}

/**
 * 解析用户意图。失败抛 Error（fail-closed）。
 * 未结算 HITL → 一律拒绝 forceLive。
 * H1：0 <= F <= maxObservedIndex。
 * H2：MVP 无持久化窗元数据 → 不在此硬拒（确认卡警告）。
 */
export function resolveForceLiveFrom(
  input: ForceLiveFromInput,
  ctx: ResolveForceLiveContext,
): ResolvedForceLive {
  if (ctx.hasUnsettledCheckpoint) {
    throw new Error(
      "forceLiveFrom is not allowed while a checkpoint is waiting or resuming; finish HITL (attach+resume) or abort first",
    );
  }

  const keys = countForceLiveKeys(input);
  if (keys === 0) {
    throw new Error("forceLiveFrom requires exactly one of callId, checkpointId, or callIndex");
  }
  if (keys > 1) {
    throw new Error("forceLiveFrom accepts only one of callId, checkpointId, or callIndex");
  }

  let resolved: ResolvedForceLive;

  if (input.callId !== undefined) {
    if (typeof input.callId !== "string" || input.callId.length === 0) {
      throw new Error("forceLiveFrom.callId must be a non-empty string");
    }
    const parsed = parseCallId(input.callId);
    if (!parsed) {
      throw new Error(
        `forceLiveFrom.callId ${JSON.stringify(input.callId)} is invalid (expected runId:callIndex)`,
      );
    }
    if (!ctx.knownRunIds.has(parsed.runId)) {
      throw new Error(
        `forceLiveFrom.callId runId ${JSON.stringify(parsed.runId)} is not in this run tree`,
      );
    }
    resolved = {
      forceLiveFromRunId: parsed.runId,
      forceLiveFromIndex: parsed.callIndex,
      source: "callId",
    };
  } else if (input.checkpointId !== undefined) {
    if (typeof input.checkpointId !== "string" || input.checkpointId.length === 0) {
      throw new Error("forceLiveFrom.checkpointId must be a non-empty string");
    }
    const site = ctx.checkpointSites.get(input.checkpointId);
    if (!site) {
      throw new Error(
        `forceLiveFrom.checkpointId ${JSON.stringify(input.checkpointId)} was not found in this run's history`,
      );
    }
    resolved = {
      forceLiveFromRunId: site.runId,
      forceLiveFromIndex: site.callIndex,
      source: "checkpointId",
    };
  } else {
    const idx = input.callIndex;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || !Number.isFinite(idx)) {
      throw new Error("forceLiveFrom.callIndex must be a finite non-negative integer");
    }
    resolved = {
      forceLiveFromRunId: ctx.topRunId,
      forceLiveFromIndex: idx,
      source: "callIndex",
    };
  }

  assertInBounds(resolved.forceLiveFromRunId, resolved.forceLiveFromIndex, ctx.maxIndexByRunId);
  return resolved;
}

/** 确认卡 H2 兜底固定句（无窗元数据时必出）。 */
export const FORCE_LIVE_PARALLEL_WARNING =
  "并行步中途重跑可能导致共享 store 与原扇出不一致；建议从该扇出的第一步重跑。";

/** 确认卡：父 forceLive 时子帧禁 journal 重放。 */
export const FORCE_LIVE_NESTED_WARNING =
  "嵌套子工作流将全部重新执行（不重放其子 journal）。";

/** 确认卡后续 checkpoint 句。 */
export const FORCE_LIVE_CHECKPOINT_REREQ_WARNING =
  "此点之后的 checkpoint 将重新请求确认（即使曾经作答）。";
