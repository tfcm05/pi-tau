/**
 * Live Replay Studio MVP（P1）：时间轴投影 + 策略拒绝高亮。
 * 挂在既有 `/workflows` ui.custom 导航器上——**不是** Pi ctx.fork。
 * Fork-from-journal = DW `resumeFromRunId` + prefix 重放。
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { workflowProjectPaths } from "../../infra/persistence/paths.js";
import {
  readPolicyDenied,
  verifyPolicyDenied,
  type DeniedVerifyStatus,
  type PolicyDeniedEvent,
} from "../../policy/index.js";
import type { PersistedRunState } from "../../infra/persistence/run.js";
import type { WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { formatGateCostSuffix } from "./visibility-annotate.js";

export type TimelineHmacStatus = DeniedVerifyStatus | "log-only";

export type TimelineKind =
  | "log"
  | "policy.denied"
  | "policy.denied.claim"
  | "agent"
  | "phase"
  | "fresh"
  | "replayed";

export interface TimelineEntry {
  kind: TimelineKind;
  at?: string;
  label: string;
  cardId?: string;
  taskKey?: string;
  toolName?: string;
  reason?: string;
  /** ok = verified sidecar; log-only/missing/bad/no-key = not authoritative for red bar. */
  hmacStatus?: TimelineHmacStatus;
  tokens?: number;
  cost?: number;
  taskKeyCost?: string;
  /** agent 行：`${runId}:${callIndex}`，供导航器 r 选点重跑。 */
  callId?: string;
}

export interface StudioRunProjection {
  runId: string;
  name: string;
  status: string;
  denied: PolicyDeniedEvent[];
  timeline: TimelineEntry[];
  hasUnverifiedDenied: boolean;
}

const fsLayer = { appendFileSync, existsSync, readFileSync } as Parameters<typeof readPolicyDenied>[0];

/** 从主 logs + sidecar 合成时间轴（只读）。 */
export function buildStudioProjection(options: {
  cwd: string;
  run: Pick<PersistedRunState, "runId" | "workflowName" | "status" | "logs" | "agents" | "tokenUsage" | "phases">;
  live?: { snapshot: WorkflowSnapshot; status: string };
}): StudioRunProjection {
  const { cwd, run, live } = options;
  const snap = live?.snapshot;
  const logs = snap?.logs?.length ? snap.logs : (run.logs ?? []);
  const agents = (snap?.agents?.length ? snap.agents : (run.agents ?? [])) as Array<{
    id?: number;
    label?: unknown;
    status?: unknown;
    tokens?: number;
    tokenUsage?: { cost?: number };
    callId?: string;
    hostGateSummary?: string;
    maxCost?: number;
  }>;
  const status = live?.status ?? run.status;
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const denied = readPolicyDenied(fsLayer, runsDir, run.runId);

  const timeline: TimelineEntry[] = [];

  for (const phase of snap?.phases ?? run.phases ?? []) {
    timeline.push({ kind: "phase", label: `phase: ${String(phase)}` });
  }

  // Sidecar is authoritative for provenance. Unsigned main-log prefixes are
  // claims only (hmacStatus=log-only) — never kind policy.denied / red bar.
  const sidecarCardIds = new Set(denied.map((ev) => ev.cardId));
  for (const line of logs) {
    if (typeof line !== "string") continue;
    if (line.startsWith("policy.denied")) {
      // M3: skip log row when sidecar already covers this cardId (avoid double-count).
      const cardMatch = line.match(/\[([^\]]+)\]/);
      if (cardMatch && sidecarCardIds.has(cardMatch[1]!)) continue;
      timeline.push({
        kind: "policy.denied.claim",
        label: line,
        hmacStatus: "log-only",
        cardId: cardMatch?.[1],
      });
      continue;
    }
    if (/replay|重放|cached/i.test(line)) {
      timeline.push({ kind: "replayed", label: line });
      continue;
    }
    timeline.push({ kind: "log", label: line });
  }

  for (const ev of denied) {
    const hmacStatus = verifyPolicyDenied(cwd, ev);
    // Verified → policy.denied (red). Unverified → claim (warning), not same provenance.
    timeline.push({
      kind: hmacStatus === "ok" ? "policy.denied" : "policy.denied.claim",
      at: ev.at,
      label: `DENIED [${ev.cardId}] ${ev.toolName}: ${ev.reason}`,
      cardId: ev.cardId,
      taskKey: ev.taskKey,
      toolName: ev.toolName,
      reason: ev.reason,
      hmacStatus,
    });
  }

  for (const a of agents) {
    const label = typeof a.label === "string" ? a.label : `agent#${a.id ?? "?"}`;
    const tokens = typeof a.tokens === "number" ? a.tokens : undefined;
    const callId = typeof (a as { callId?: unknown }).callId === "string"
      ? (a as { callId: string }).callId
      : undefined;
    const gate = formatGateCostSuffix({
      hostGateSummary: typeof a.hostGateSummary === "string" ? a.hostGateSummary : undefined,
      maxCost: typeof a.maxCost === "number" ? a.maxCost : undefined,
    });
    timeline.push({
      kind: "agent",
      label: `${String(a.status ?? "?")} ${label}${callId ? ` · ${callId}` : ""}${gate}`,
      tokens,
      cost: a.tokenUsage?.cost,
      taskKeyCost: label,
      callId,
    });
  }

  if (run.tokenUsage) {
    const tu = run.tokenUsage as { input?: number; cost?: number };
    timeline.push({
      kind: "fresh",
      label: `run tokens≈${tu.input ?? "?"}`,
      cost: tu.cost,
    });
  }

  return {
    runId: run.runId,
    name: snap?.name ?? run.workflowName,
    status,
    denied,
    timeline,
    hasUnverifiedDenied:
      denied.some((ev) => {
        const s = verifyPolicyDenied(cwd, ev);
        return s === "bad" || s === "missing" || s === "no-key";
      }) ||
      logs.some((l) => {
        if (typeof l !== "string" || !l.startsWith("policy.denied")) return false;
        const cardMatch = l.match(/\[([^\]]+)\]/);
        // Mirror of a sidecar row is not an unverified claim.
        if (cardMatch && sidecarCardIds.has(cardMatch[1]!)) return false;
        return true;
      }),
  };
}

/**
 * 列表红条：仅当 sidecar 存在且 HMAC verify === "ok"。
 * 未签名 logs / 坏 hmac 不得点亮与已校验同色的红条。
 */
export function runHasPolicyDenied(cwd: string, runId: string, _logs?: string[]): boolean {
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const denied = readPolicyDenied(fsLayer, runsDir, runId);
  return denied.some((ev) => verifyPolicyDenied(cwd, ev) === "ok");
}

/** 最近一条校验通过的 denied cardId（钉列表用）。 */
export function latestVerifiedDeniedCardId(cwd: string, runId: string): string | undefined {
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const denied = readPolicyDenied(fsLayer, runsDir, runId);
  for (let i = denied.length - 1; i >= 0; i--) {
    const ev = denied[i]!;
    if (verifyPolicyDenied(cwd, ev) === "ok") return ev.cardId;
  }
  return undefined;
}

