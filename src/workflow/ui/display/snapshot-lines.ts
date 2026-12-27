/**
 * 把 Snapshot 转换成一种行模型，display 与 panel 等后端只负责渲染。这里不再添加平行的阶段
 * 分桶或 agent 截断逻辑。
 */

import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { tallyAgentStatuses } from "../../infra/runtime/snapshot.js";

export type SnapshotLine =
  | {
      kind: "header";
      name: string;
      doneCount: number;
      agentCount: number;
      errorCount: number;
      runningCount: number;
      tokenUsage: WorkflowSnapshot["tokenUsage"];
    }
  | {
      kind: "phase";
      title: string;
      marker: "▶" | "✓" | " ";
      done: number;
      total: number;
      running: number;
      errors: number;
      skipped: number;
    }
  | {
      kind: "agent";
      id: string;
      /** `${runId}:${callIndex}`；`rerun <id> <callId>` 要用它。 */
      callId?: string;
      status: WorkflowAgentSnapshot["status"];
      label: string;
      phase: string | undefined;
      tokenUsage: WorkflowAgentSnapshot["tokenUsage"];
      tokens: WorkflowAgentSnapshot["tokens"];
      model: WorkflowAgentSnapshot["model"];
      result: WorkflowAgentSnapshot["result"];
    }
  | { kind: "more"; count: number }
  | { kind: "unphased-header" };

export interface ToSnapshotLinesOptions {
  maxAgents?: number;
  /** 是否输出 header 行（工具前台要；面板 body 不要）。默认 true。 */
  includeHeader?: boolean;
  /** 是否收录无 phase 的 agent（display 要；面板用「（无阶段）」桶时也可关）。默认 true。 */
  includeUnphased?: boolean;
}

function phaseMarker(
  running: number,
  complete: boolean,
  isCurrent: boolean,
): "▶" | "✓" | " " {
  if (running > 0 || (!complete && isCurrent)) return "▶";
  if (complete) return "✓";
  return " ";
}

function counts(agents: readonly WorkflowAgentSnapshot[]) {
  const tally = tallyAgentStatuses(agents);
  return {
    done: tally.done,
    running: tally.running,
    errors: tally.error,
    skipped: tally.skipped,
    complete: tally.total > 0 && tally.done + tally.error + tally.skipped === tally.total,
  };
}

function agentLine(agent: WorkflowAgentSnapshot): Extract<SnapshotLine, { kind: "agent" }> {
  return {
    kind: "agent",
    id: String(agent.id),
    status: agent.status,
    callId: agent.callId,
    label: agent.label,
    phase: agent.phase,
    tokenUsage: agent.tokenUsage,
    tokens: agent.tokens,
    model: agent.model,
    result: agent.result,
  };
}

/**
 * 唯一阶段分桶 + agent 截断入口。各 UI 后端据此拼字符串，勿再 filter 一遍。
 */
export function toSnapshotLines(
  snapshot: WorkflowSnapshot,
  options: ToSnapshotLinesOptions = {},
): SnapshotLine[] {
  const maxAgents =
    options.maxAgents !== undefined && options.maxAgents > 0
      ? Math.max(1, Math.floor(options.maxAgents))
      : 8;
  const includeHeader = options.includeHeader !== false;
  const includeUnphased = options.includeUnphased !== false;

  const lines: SnapshotLine[] = [];
  if (includeHeader) {
    lines.push({
      kind: "header",
      name: snapshot.name,
      doneCount: snapshot.doneCount,
      agentCount: snapshot.agentCount,
      errorCount: snapshot.errorCount,
      runningCount: snapshot.runningCount,
      tokenUsage: snapshot.tokenUsage,
    });
  }

  const phaseNames = snapshot.phases.length
    ? [...snapshot.phases]
    : [...new Set(snapshot.agents.map((a) => a.phase).filter(Boolean) as string[])];

  const agentsByPhase = new Map<string, WorkflowAgentSnapshot[]>();
  for (const agent of snapshot.agents) {
    if (!agent.phase) continue;
    let bucket = agentsByPhase.get(agent.phase);
    if (!bucket) {
      bucket = [];
      agentsByPhase.set(agent.phase, bucket);
    }
    bucket.push(agent);
  }

  const rendered = new Set<WorkflowAgentSnapshot>();
  for (const phase of phaseNames) {
    const agents = agentsByPhase.get(phase) ?? [];
    for (const a of agents) rendered.add(a);
    const c = counts(agents);
    lines.push({
      kind: "phase",
      title: phase,
      marker: phaseMarker(c.running, c.complete, snapshot.currentPhase === phase),
      done: c.done,
      total: agents.length,
      running: c.running,
      errors: c.errors,
      skipped: c.skipped,
    });
    const visible = agents.slice(-maxAgents);
    for (const agent of visible) lines.push(agentLine(agent));
    if (agents.length > visible.length) {
      lines.push({ kind: "more", count: agents.length - visible.length });
    }
  }

  if (includeUnphased) {
    const unphased = snapshot.agents.filter((a) => !rendered.has(a));
    if (unphased.length) {
      lines.push({ kind: "unphased-header" });
      for (const agent of unphased.slice(-maxAgents)) lines.push(agentLine(agent));
      if (unphased.length > maxAgents) {
        lines.push({ kind: "more", count: unphased.length - maxAgents });
      }
    }
  }

  return lines;
}
