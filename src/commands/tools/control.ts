import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { aggregateAgentUsage, tokenFigures } from "../../ui/display/index.js";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { runSummary, type PersistedRunState, type RunStatus } from "../../infra/persistence/run.js";
import type { WorkflowManager } from "../../manager/index.js";
import {
  deliverRunSignal,
  isSignalableStatus,
  normalizeSignalPayload,
} from "../../workflow/signal.js";

// 工具顶层参数 schema 必须是 JSON Schema 对象（`type: "object"`）。两个对象的判别式
// Type.Union 会序列化为无 `type` 的顶层 `anyOf`，严格的提供方（如 DeepSeek）会以
// "schema must be type object, got type: null" 拒绝。因此 schema 是单一对象：`action`
// 是完整动词集合，`runId` 在 schema 层可选。各动作的要求（除 `list` 外都需要 runId，
// 且 `list` 不接受 runId）在 normalizeInput() 中运行时强制，并在 execute() 中再次守护。
const workflowControlSchema = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("list"),
        Type.Literal("status"),
        Type.Literal("pause"),
        Type.Literal("resume"),
        Type.Literal("stop"),
        Type.Literal("signal"),
        Type.Literal("resetCheckpoint"),
      ],
      {
        description:
          "list = all runs (no runId); status/pause/resume/stop/signal/resetCheckpoint act on one run and require runId. resetCheckpoint clears unsettled HITL (not forceLive). signal delivers a DW in-process waitForSignal (not Pi waitForEvent).",
      },
    ),
    runId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Canonical workflow run ID. Required for status, pause, resume, and stop; omit for list.",
      }),
    ),
    checkpointId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "HITL checkpoint ID: for resume = attach target with response; for resetCheckpoint = unsettled waiting/resuming id to clear.",
      }),
    ),
    resumeMode: Type.Optional(
      Type.Union([Type.Literal("prefix"), Type.Literal("replay-completed")], {
        description:
          "Journal replay policy. For resume only. prefix (default): the first changed, new, or never-completed call onward re-runs. replay-completed: completed calls in the same parallel() or pipeline() window also replay across a never-completed gap. Omitted keeps the policy stored on the run.",
      }),
    ),
    forceLiveFromCallId: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "For resume only: force live from this callId (runId:callIndex). Mutually exclusive with forceLiveFromCheckpointId and with HITL checkpointId. Not an attach.",
      }),
    ),
    forceLiveFromCheckpointId: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "For resume only: force live from a historical durable checkpoint anchor. Not HITL attach. Mutually exclusive with forceLiveFromCallId and checkpointId.",
      }),
    ),
    signalName: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Signal name for action=signal (matches waitForSignal(name) in the workflow script).",
      }),
    ),
    signalPayload: Type.Optional(
      Type.Unknown({
        description: "Optional JSON payload delivered with action=signal.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type WorkflowControlInput = Static<typeof workflowControlSchema>;

export interface WorkflowControlToolOptions {
  manager?: WorkflowManager;
  /** 实时管理器访问器，扩展可能替换它时，优先于闭包捕获的 manager。 */
  getManager?: () => WorkflowManager;
}

export interface WorkflowControlRunDetails {
  runId: string;
  workflowName: string;
  status: RunStatus;
  phase: string | null;
  checkpoint: Pick<NonNullable<PersistedRunState["checkpoint"]>, "checkpointId" | "kind" | "status"> | null;
  counts: {
    total: number;
    done: number;
    running: number;
    queued: number;
    error: number;
    skipped: number;
  };
  activeLabels: string[];
  tokenTotal: number;
  /** tokenTotal 含字符启发式估算——展示需加 "~" 前缀。 */
  tokenTotalEstimated: boolean;
}

type ControlResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

export function createWorkflowControlTool(
  options: WorkflowControlToolOptions,
): ToolDefinition<typeof workflowControlSchema, Record<string, unknown>> {
  const getManager = (): WorkflowManager => {
    const m = options.getManager?.() ?? options.manager;
    if (!m) throw new Error("workflow_control: no WorkflowManager configured");
    return m;
  };
  return defineTool({
    name: "workflow_control",
    label: "Workflow Control",
    description:
      "List and inspect workflow runs, or pause, resume, stop, signal, and resetCheckpoint (clear unsettled HITL) them directly without the user issuing a slash command. Prefer it inside /plan; the tool stays registered outside planning mode, and /workflows remains available. signal = DW in-process waitForSignal delivery (not Pi waitForEvent).",
    promptSnippet: "Inspect and manage workflow runs directly by canonical run ID",
    promptGuidelines: [
      "Use workflow_control for workflow run lifecycle management inside /plan; do not ask the user to type /workflows when this tool can perform the action.",
      "Use stop to terminate or quit a run. Closing the navigator does not stop a run.",
    ],
    parameters: workflowControlSchema,
    prepareArguments: normalizeInput,
    async execute(_toolCallId, params) {
      const manager = getManager();
      if (params.action === "list") {
        const runs = manager.listRuns();
        const summaries = runs.map((run) => summarizeRun(run, manager.getSnapshot(run.runId)));
        return result(
          summaries.length
            ? `action=list result=ok runs=${summaries.length}\n${summaries.map(formatRun).join("\n")}`
            : "action=list result=ok runs=0",
          { action: "list", result: "ok", runs: summaries },
        );
      }

      // runId 在 schema 中是可选的（见 workflowControlSchema），但对每个非 list 动作
      // 都是必需的，normalizeInput 已强制此要求，此守护既收窄类型，也在模型以某种方式
      // 不带 runId 调用运行动作时返回结构化错误。
      if (!params.runId) return controlError(params.action, "", "runId is required for this action", ["list"]);
      const run = findRun(manager, params.runId);
      if (!run) return controlError(params.action, params.runId, "run not found", ["list"]);

      try {
        switch (params.action) {
          case "status": {
            const summary = summarizeRun(run, manager.getSnapshot(run.runId));
            return result(`action=status result=ok ${formatRun(summary)}`, {
              action: "status",
              result: "ok",
              run: summary,
            });
          }
          case "pause":
            if (!manager.pause(run.runId)) return invalidTransition("pause", run);
            return actionSuccess("pause", "paused", currentSummary(manager, run));
          case "resume": {
            const forceLiveFrom =
              params.forceLiveFromCallId !== undefined
                ? { callId: params.forceLiveFromCallId }
                : params.forceLiveFromCheckpointId !== undefined
                  ? { checkpointId: params.forceLiveFromCheckpointId }
                  : undefined;
            const resumeOptions =
              params.checkpointId === undefined &&
              params.resumeMode === undefined &&
              forceLiveFrom === undefined
                ? undefined
                : {
                    ...(params.checkpointId === undefined ? {} : { checkpointId: params.checkpointId }),
                    ...(params.resumeMode === undefined ? {} : { resumeMode: params.resumeMode }),
                    ...(forceLiveFrom === undefined ? {} : { forceLiveFrom }),
                  };
            if (!(await manager.resume(run.runId, resumeOptions))) return invalidTransition("resume", run);
            return actionSuccess("resume", "resumed", currentSummary(manager, run));
          }
          case "stop":
            if (!manager.stop(run.runId)) return invalidTransition("stop", run);
            return actionSuccess("stop", "stopped", currentSummary(manager, run));
          case "resetCheckpoint": {
            if (!params.checkpointId) {
              return controlError("resetCheckpoint", run.runId, "checkpointId is required", allowedActions(run.status));
            }
            const ok = await manager.resetCheckpoint(run.runId, params.checkpointId);
            if (!ok) return invalidTransition("resetCheckpoint", run);
            return actionSuccess("resetCheckpoint", "reset", currentSummary(manager, run));
          }
          case "signal": {
            // H2: lifecycle gate — only running/paused; never poison buses for unknown/terminal.
            if (!isSignalableStatus(run.status)) return invalidTransition("signal", run);
            const name = params.signalName?.trim();
            if (!name) {
              return controlError("signal", run.runId, "signalName is required", allowedActions(run.status));
            }
            let payload: unknown;
            try {
              payload = normalizeSignalPayload(params.signalPayload);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              return controlError("signal", run.runId, message, allowedActions(run.status));
            }
            const delivered = deliverRunSignal(run.runId, name, payload);
            return result(
              `action=signal result=ok runId=${run.runId} name=${delivered.name} at=${delivered.at}`,
              { action: "signal", result: "ok", runId: run.runId, signal: delivered },
            );
          }
        }
      } catch (err) {
        // 瞬态持久化 I/O 错误（或管理器的任何意外抛出）不应以原始堆栈跟踪呈现给模型，
        // 而应通过工具正常的结构化错误形态报告。
        const message = err instanceof Error ? err.message : String(err);
        return controlError(params.action, run.runId, message, allowedActions(run.status));
      }
    },
  });
}

function normalizeInput(value: unknown): WorkflowControlInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("workflow_control requires an object argument");
  }
  const input = value as Record<string, unknown>;
  const actions = new Set(["list", "status", "pause", "resume", "stop", "signal", "resetCheckpoint"]);
  if (typeof input.action !== "string" || !actions.has(input.action)) {
    throw new Error("workflow_control requires action: list|status|pause|resume|stop|signal|resetCheckpoint");
  }

  const allowedKeys =
    input.action === "list"
      ? new Set(["action"])
      : input.action === "resume"
        ? new Set([
            "action",
            "runId",
            "checkpointId",
            "resumeMode",
            "forceLiveFromCallId",
            "forceLiveFromCheckpointId",
          ])
        : input.action === "signal"
          ? new Set(["action", "runId", "signalName", "signalPayload"])
          : input.action === "resetCheckpoint"
            ? new Set(["action", "runId", "checkpointId"])
            : new Set(["action", "runId"]);
  const extraKey = Object.keys(input).find((key) => !allowedKeys.has(key));
  if (extraKey) throw new Error(`workflow_control action "${input.action}" does not accept ${extraKey}`);

  if (input.action !== "list" && (typeof input.runId !== "string" || !input.runId.trim())) {
    throw new Error(`workflow_control action "${input.action}" requires runId`);
  }
  if (
    input.action === "resume" &&
    Object.hasOwn(input, "checkpointId") &&
    (typeof input.checkpointId !== "string" || input.checkpointId.length === 0)
  ) {
    throw new Error('workflow_control action "resume" requires a non-empty checkpointId');
  }
  if (
    input.action === "resume" &&
    Object.hasOwn(input, "resumeMode") &&
    input.resumeMode !== "prefix" &&
    input.resumeMode !== "replay-completed"
  ) {
    throw new Error('workflow_control action "resume" requires resumeMode "prefix" or "replay-completed"');
  }
  if (input.action === "resume") {
    const hasCall = Object.hasOwn(input, "forceLiveFromCallId");
    const hasCp = Object.hasOwn(input, "forceLiveFromCheckpointId");
    if (hasCall && hasCp) {
      throw new Error(
        'workflow_control action "resume" accepts only one of forceLiveFromCallId or forceLiveFromCheckpointId',
      );
    }
    if ((hasCall || hasCp) && Object.hasOwn(input, "checkpointId")) {
      throw new Error(
        'workflow_control action "resume" cannot combine forceLiveFrom* with HITL checkpointId',
      );
    }
    if (hasCall && (typeof input.forceLiveFromCallId !== "string" || !input.forceLiveFromCallId)) {
      throw new Error('workflow_control action "resume" requires a non-empty forceLiveFromCallId');
    }
    if (hasCp && (typeof input.forceLiveFromCheckpointId !== "string" || !input.forceLiveFromCheckpointId)) {
      throw new Error('workflow_control action "resume" requires a non-empty forceLiveFromCheckpointId');
    }
  }
  if (
    input.action === "signal" &&
    (typeof input.signalName !== "string" || !input.signalName.trim())
  ) {
    throw new Error('workflow_control action "signal" requires signalName');
  }
  if (input.action === "resetCheckpoint") {
    if (Object.hasOwn(input, "forceLiveFromCallId") || Object.hasOwn(input, "forceLiveFromCheckpointId")) {
      throw new Error('workflow_control action "resetCheckpoint" cannot combine with forceLiveFrom*');
    }
    if (typeof input.checkpointId !== "string" || !input.checkpointId) {
      throw new Error('workflow_control action "resetCheckpoint" requires checkpointId');
    }
  }
  return input as WorkflowControlInput;
}

function result(text: string, details: Record<string, unknown>): ControlResult {
  return { content: [{ type: "text", text }], details };
}

function findRun(manager: WorkflowManager, runId: string): PersistedRunState | undefined {
  return manager.listAllRuns().find((candidate) => candidate.runId === runId);
}

function currentSummary(manager: WorkflowManager, fallback: PersistedRunState): WorkflowControlRunDetails {
  const current = findRun(manager, fallback.runId) ?? fallback;
  return summarizeRun(current, manager.getSnapshot(current.runId));
}

function actionSuccess(action: string, actionResult: string, run: WorkflowControlRunDetails): ControlResult {
  return result(`action=${action} result=${actionResult} ${formatRun(run)}`, {
    action,
    result: actionResult,
    run,
  });
}

function invalidTransition(action: string, run: PersistedRunState): ControlResult {
  return controlError(action, run.runId, `cannot ${action} run with status ${run.status}`, allowedActions(run.status));
}

function controlError(action: string, runId: string, message: string, allowed: string[]): ControlResult {
  return result(
    `action=${action} result=error runId=${runId} error=${message} allowed=${allowed.join(",") || "none"}`,
    { action, result: "error", runId, error: message, allowedActions: allowed },
  );
}

function allowedActions(status: RunStatus): string[] {
  switch (status) {
    case "running":
      return ["status", "pause", "stop", "signal"];
    case "paused":
      return ["status", "resume", "stop", "signal", "resetCheckpoint"];
    case "failed":
    case "pending":
      return ["status", "resume"];
    case "completed":
    case "aborted":
      return ["status"];
  }
}

function summarizeRun(run: PersistedRunState, live?: WorkflowSnapshot | null): WorkflowControlRunDetails {
  // 非 live：用头部摘要；status/list 不为了计数去加载完整历史。
  const summary = runSummary(run);
  const agents = live?.agents ?? [];
  const counts = live
    ? countAgents(agents)
    : {
        total: summary.total,
        done: summary.done,
        running: summary.running,
        queued: summary.queued,
        error: summary.error,
        skipped: summary.skipped,
      };
  const liveUsage = tokenFigures(live?.tokenUsage);
  const persistedUsage = tokenFigures(run.tokenUsage);
  const agentUsage = live ? aggregateAgentUsage(agents) : summary.usage;
  return {
    runId: run.runId,
    workflowName: live?.name ?? run.workflowName,
    status: run.status,
    phase: live?.currentPhase ?? run.currentPhase ?? null,
    checkpoint: summary.checkpoint,
    counts,
    activeLabels: live
      ? agents.filter((agent) => agent.status === "running").map((agent) => agent.label)
      : summary.activeLabels,
    tokenTotal: Math.max(
      liveUsage.fresh + liveUsage.cacheRead,
      persistedUsage.fresh + persistedUsage.cacheRead,
      agentUsage.fresh + agentUsage.cacheRead,
    ),
    // 三个来源任一为估算即标记整行——与 tokenTotal 取三者最大值同一口径，
    // 而不能只看被选中的那一份（Math.max 不告诉我们是哪一份胜出）。
    tokenTotalEstimated: liveUsage.estimated || persistedUsage.estimated || agentUsage.estimated,
  };
}

function countAgents(agents: Array<Pick<WorkflowAgentSnapshot, "status">>): WorkflowControlRunDetails["counts"] {
  return {
    total: agents.length,
    done: agents.filter((agent) => agent.status === "done").length,
    running: agents.filter((agent) => agent.status === "running").length,
    queued: agents.filter((agent) => agent.status === "queued").length,
    error: agents.filter((agent) => agent.status === "error").length,
    skipped: agents.filter((agent) => agent.status === "skipped").length,
  };
}

function formatRun(run: WorkflowControlRunDetails): string {
  const active = run.activeLabels.join(",") || "-";
  const checkpoint = JSON.stringify(run.checkpoint ?? null);
  return `runId=${run.runId} name=${quote(run.workflowName)} status=${run.status} phase=${quote(run.phase ?? "-")} checkpoint=${checkpoint} total=${run.counts.total} done=${run.counts.done} running=${run.counts.running} queued=${run.counts.queued} error=${run.counts.error} skipped=${run.counts.skipped} active=${quote(active)} tokens=${run.tokenTotalEstimated ? "~" : ""}${run.tokenTotal}`;
}

function quote(value: string): string {
  return JSON.stringify(value);
}
