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

export type TimelineKind = "log" | "policy.denied" | "agent" | "phase" | "fresh" | "replayed";

export interface TimelineEntry {
  kind: TimelineKind;
  at?: string;
  label: string;
  cardId?: string;
  taskKey?: string;
  toolName?: string;
  reason?: string;
  hmacStatus?: DeniedVerifyStatus;
  tokens?: number;
  cost?: number;
  taskKeyCost?: string;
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
  }>;
  const status = live?.status ?? run.status;
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const denied = readPolicyDenied(fsLayer, runsDir, run.runId);

  const timeline: TimelineEntry[] = [];

  for (const phase of snap?.phases ?? run.phases ?? []) {
    timeline.push({ kind: "phase", label: `phase: ${String(phase)}` });
  }

  for (const line of logs) {
    if (typeof line !== "string") continue;
    if (line.startsWith("policy.denied")) {
      timeline.push({ kind: "policy.denied", label: line });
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
    timeline.push({
      kind: "policy.denied",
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
    timeline.push({
      kind: "agent",
      label: `${String(a.status ?? "?")} ${label}`,
      tokens,
      cost: a.tokenUsage?.cost,
      taskKeyCost: label,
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
    hasUnverifiedDenied: denied.some((ev) => {
      const s = verifyPolicyDenied(cwd, ev);
      return s === "bad" || s === "missing" || s === "no-key";
    }),
  };
}

/** 该 run 是否有策略拒绝（列表红条）。 */
export function runHasPolicyDenied(cwd: string, runId: string, logs?: string[]): boolean {
  if (logs?.some((l) => typeof l === "string" && l.startsWith("policy.denied"))) return true;
  const runsDir = workflowProjectPaths(cwd).runsDir;
  return readPolicyDenied(fsLayer, runsDir, runId).length > 0;
}

