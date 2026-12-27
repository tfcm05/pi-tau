/**
 * 从指定位置强制 live 执行：把 callId 或顶层的 callIndex 解析成
 * (forceLiveFromRunId, forceLiveFromIndex)。该选项与 replayPolicy 正交，也不会改变 callHash。
 */

export type ForceLiveFromInput = {
  callId?: string;
  callIndex?: number;
};

export type ResolvedForceLive = {
  forceLiveFromRunId: string;
  forceLiveFromIndex: number;
  source: "callId" | "callIndex";
};

export type ResolveForceLiveContext = {
  topRunId: string;
  knownRunIds: ReadonlySet<string>;
  /** 每个帧已知调用的最大 index；接纳重跑前仍需核实目标的精确身份。 */
  maxIndexByRunId: ReadonlyMap<string, number>;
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
  if (input.callIndex !== undefined) n++;
  return n;
}

/** 由已知调用位置计算每个帧的最大 index。 */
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
  // 无条目 ⇒ maxObserved = -1 ⇒ 全部拒绝
  if (maxObs === undefined) {
    throw new Error(
      `forceLiveFrom: run ${JSON.stringify(runId)} has no recorded calls to rerun from`,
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
 * 下界 F 须满足 0 <= F <= maxObservedIndex（见 assertInBounds）。
 * 范围拓宽和确认在运行管理器读取完整调用事实后进行。
 */
export function resolveForceLiveFrom(
  input: ForceLiveFromInput,
  ctx: ResolveForceLiveContext,
): ResolvedForceLive {
  const keys = countForceLiveKeys(input);
  if (keys === 0) {
    throw new Error("forceLiveFrom requires exactly one of callId or callIndex");
  }
  if (keys > 1) {
    throw new Error("forceLiveFrom accepts only one of callId or callIndex");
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
