/**
 * 失败重跑锚点：从当前快照解析 forceLiveFrom.callId（零新执行语义）。
 * 合同：设计 v1.1.1 §3（失败锚点排序与 live/persisted 优先级）。
 */

import type { PersistedRunState } from "../../infra/persistence/run.js";
import { sanitizeRenderText } from "../../infra/runtime/sanitize.js";
import { parseCallId } from "../../workflow/force-live.js";

export type FailAgentLike = {
  id?: number;
  status?: string;
  callId?: string;
  label?: string;
  error?: string;
  errorCode?: string;
};

export type FailedForceLiveTarget = {
  callId: string;
  callIndex: number;
  /** parseCallId 得到的 runId 段 */
  callRunId: string;
  agentLabel: string;
  agentError?: string;
  agentErrorCode?: string;
  runError?: string;
  runErrorCode?: string;
  /** 同快照内 error 且 callId 可解析的 agent 数；>1 时确认卡提示 */
  errorAgentCount: number;
};

type RunPick = Pick<PersistedRunState, "runId" | "error" | "errorCode" | "agents">;

type Cand = {
  agent: FailAgentLike;
  callId: string;
  callIndex: number;
  callRunId: string;
  topMatch: boolean;
};

/** 显式传入 liveAgents（含 []）则用之；undefined 才回退 persisted.agents。 */
function pickAgents(run: Pick<PersistedRunState, "agents">, liveAgents?: ReadonlyArray<FailAgentLike>): FailAgentLike[] {
  if (liveAgents !== undefined) return Array.from(liveAgents);
  return Array.isArray(run.agents) ? run.agents : [];
}

function collectCandidates(agents: ReadonlyArray<FailAgentLike>, topRunId: string): Cand[] {
  const out: Cand[] = [];
  for (const agent of agents) {
    if (agent.status !== "error") continue;
    const callId = typeof agent.callId === "string" ? agent.callId.trim() : "";
    if (!callId) continue;
    const parsed = parseCallId(callId);
    if (!parsed) continue;
    out.push({
      agent,
      callId,
      callIndex: parsed.callIndex,
      callRunId: parsed.runId,
      topMatch: parsed.runId === topRunId,
    });
  }
  // 顶层 runId 优先 → callIndex 升序 → callId 稳定次序
  out.sort((a, b) => {
    if (a.topMatch !== b.topMatch) return a.topMatch ? -1 : 1;
    if (a.callIndex !== b.callIndex) return a.callIndex - b.callIndex;
    if (a.callId < b.callId) return -1;
    if (a.callId > b.callId) return 1;
    return 0;
  });
  return out;
}

function toTarget(c: Cand, run: Pick<PersistedRunState, "error" | "errorCode">, errorAgentCount: number): FailedForceLiveTarget {
  const label = typeof c.agent.label === "string" ? c.agent.label : String(c.agent.label ?? "");
  return {
    callId: c.callId,
    callIndex: c.callIndex,
    callRunId: c.callRunId,
    agentLabel: label,
    agentError: typeof c.agent.error === "string" ? c.agent.error : undefined,
    agentErrorCode: c.agent.errorCode,
    runError: run.error,
    runErrorCode: run.errorCode,
    errorAgentCount,
  };
}

/**
 * 默认锚点：当前快照 error+可解析 callId；顶层优先、callIndex 升序。
 * 找不到 → undefined（不猜裸 index / 不从 run.error 反推）。
 */
export function resolveFailedForceLiveTarget(
  run: RunPick,
  liveAgents?: ReadonlyArray<FailAgentLike>,
): FailedForceLiveTarget | undefined {
  const cands = collectCandidates(pickAgents(run, liveAgents), run.runId);
  if (!cands.length) return undefined;
  return toTarget(cands[0]!, run, cands.length);
}

/**
 * detail/agents 覆盖：preferred 当前 error+callId 优先；errorAgentCount 仍用全集。
 */
export function resolveFailedForceLiveTargetForView(
  run: RunPick,
  liveAgents: ReadonlyArray<FailAgentLike> | undefined,
  preferred?: { callId?: string; agentId?: number },
): FailedForceLiveTarget | undefined {
  const agents = pickAgents(run, liveAgents);
  const cands = collectCandidates(agents, run.runId);
  const errorAgentCount = cands.length;
  const fallback = cands.length ? toTarget(cands[0]!, run, errorAgentCount) : undefined;

  let preferredCallId = typeof preferred?.callId === "string" && preferred.callId.trim() ? preferred.callId.trim() : undefined;
  if (!preferredCallId && preferred?.agentId != null) {
    const hit = agents.find((a) => a.id === preferred.agentId);
    if (hit && typeof hit.callId === "string" && hit.callId.trim()) preferredCallId = hit.callId.trim();
  }
  if (!preferredCallId) return fallback;

  const match = cands.find((c) => c.callId === preferredCallId);
  return match ? toTarget(match, run, errorAgentCount) : fallback;
}

/** 列表/确认卡短摘要；截断并去控制字符。 */
export function formatFailSummaryLine(t: FailedForceLiveTarget, maxLen = 72): string {
  const code = t.agentErrorCode ?? t.runErrorCode ?? "";
  const errRaw = t.agentError ?? t.runError ?? "";
  const err = sanitizeRenderText(errRaw).replace(/\s+/g, " ").trim();
  const parts = ["失败"];
  if (code) parts.push(String(code));
  const label = sanitizeRenderText(t.agentLabel).replace(/\s+/g, " ").trim();
  if (label) parts.push(label);
  if (t.callId) parts.push(t.callId);
  let line = parts.join(" · ");
  if (err) line += ` — ${err}`;
  line = sanitizeRenderText(line).replace(/\s+/g, " ").trim();
  if (line.length <= maxLen) return line;
  return `${line.slice(0, Math.max(0, maxLen - 1))}…`;
}

/** 无锚点时仍可展示 run 级错误（只读；R 仍禁用）。 */
export function formatFailSummaryFallback(
  run: { error?: string; errorCode?: string },
  maxLen = 72,
): string | undefined {
  if (!run.error && !run.errorCode) return undefined;
  const parts = ["失败"];
  if (run.errorCode) parts.push(String(run.errorCode));
  let line = parts.join(" · ");
  if (run.error) {
    const err = sanitizeRenderText(run.error).replace(/\s+/g, " ").trim();
    if (err) line += ` — ${err}`;
  }
  line = sanitizeRenderText(line).replace(/\s+/g, " ").trim();
  if (!line || line === "失败") return undefined;
  if (line.length <= maxLen) return line;
  return `${line.slice(0, Math.max(0, maxLen - 1))}…`;
}

/** H1-A / §4.4：仅 failed 可走有效 R；aborted 短路文案。 */
export type RerunFromFailedGate = "ok" | "aborted" | "not-failed" | "missing";

export function rerunFromFailedGate(status: string | undefined): RerunFromFailedGate {
  if (status === undefined) return "missing";
  if (status === "aborted") return "aborted";
  if (status === "failed") return "ok";
  return "not-failed";
}

export const ABORTED_RERUN_NOTIFY =
  "已中止，不能从失败步重跑；可用小写 r 新开";
