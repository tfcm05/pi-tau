import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { aggregateAgentUsage, tokenFigures } from "../../ui/display/index.js";
import { tallyAgentStatuses, type AgentStatusTally } from "../../infra/runtime/snapshot.js";
import { executionSeqOf, runSummary, type PersistedRunState, type RunStatus } from "../../infra/persistence/run.js";
import type {WorkflowManager} from "../../manager/index.js";
import { currentExecution, runRecord } from "../../manager/lookup.js";
import { saveRunAsTemplate } from "../../manager/save-template.js";
import { lifecycleMessage } from "../../manager/lifecycle.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { readLogTail, runLogPath } from "../../infra/persistence/run-log.js";

// 工具顶层参数 schema 必须是 JSON Schema 对象（`type: "object"`）。两个对象的判别方式
// Type.Union 会序列化为无 `type` 的顶层 `anyOf`，严格的提供方（如 DeepSeek）会以
// "schema must be type object, got type: null" 拒绝。因此 schema 是单一对象：`action`
// 是完整动词集合，`runId` 在 schema 层可选。各动作的字段要求在 normalizeInput() 中运行时强制，并在 execute() 中再次守护。
const workflowControlSchema = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("list"),
        Type.Literal("status"),
        Type.Literal("stop"),
        Type.Literal("recover"),
        Type.Literal("delete"),
        Type.Literal("logs"),
        Type.Literal("save"),
      ],
      {
        description:
          "stop ends the current execution without dropping committed progress or scheduling an automatic recovery. recover keeps the original run unless destination=new. fromStart explicitly starts at the beginning. An agent can be stopped or recovered in place with scope=agent and callId. Repeating work is never implicitly authorized. delete removes the record.",
      },
    ),
    runId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Canonical workflow run ID. Omit for list and save; optional for save (defaults to the latest visible run with a script). Required otherwise.",
      }),
    ),
    destination: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("new")])),
    fromStart: Type.Optional(Type.Literal(true)),
    scope: Type.Optional(Type.Literal("agent")),
    callId: Type.Optional(Type.String({ minLength: 1, description: "Agent call for scope=agent, or Workflow recovery starting at that call." })),
    lines: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 5000,
        description: "For logs: how many trailing log lines to print (default 40).",
      }),
    ),
    saveName: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "For save: the saved workflow name (becomes runnable via the workflow tool's name parameter).",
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
  /** 项目根；`logs` 用它定位日志。缺省 `process.cwd()`。 */
  getCwd?: () => string;
  /** saved 存储；`save` 用它写入。缺省时 `save` 报错而不是静默失败。 */
  getStorage?: () => WorkflowStorage | undefined;
}

export interface WorkflowControlRunDetails {
  runId: string;
  workflowName: string;
  status: RunStatus;
  executionSeq: number;
  errorCode?: PersistedRunState["errorCode"];
  settlementBlocked?: PersistedRunState["settlementBlocked"];
  pauseReason?: string;
  recoveryCallId?: string;
  stopRequested?: true;
  phase: string | null;
  /** `AgentStatusTally` 去掉 `active`：调用方要的是各项明细，不是合并后的在跑数。 */
  counts: Omit<AgentStatusTally, "active">;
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
      "List and inspect workflow runs, or stop and recover them directly without the user issuing a slash command. The main Agent can request same-run recovery of failed workflow work with this tool; it will not repeat uncertain effects or bypass a manual stop.",
    promptSnippet: "Inspect and manage workflow runs directly by canonical run ID",
    promptGuidelines: [
      "Use workflow_control in ordinary main sessions; /goal does not restrict it. The user can also manage runs with /workflows.",
      "Use stop to stop execution while retaining saved progress; recovery never overrides a manual stop.",
    ],
    parameters: workflowControlSchema,
    prepareArguments: normalizeInput,
    async execute(_toolCallId, params, _signal, _onUpdate) {
      const manager = getManager();
      if (params.action === "list") {
        const runs = manager.listRuns();
        const summaries = runs.map((run) => summarizeRun(manager, run));
        return result(
          summaries.length
            ? `action=list result=ok runs=${summaries.length}\n${summaries.map(formatRun).join("\n")}`
            : "action=list result=ok runs=0",
          { action: "list", result: "ok", runs: summaries },
        );
      }

      if (params.action === "logs") {
        const path = runLogPath(options.getCwd?.() ?? process.cwd(), params.runId ?? "");
        const text = readLogTail(path, params.lines ?? 40);
        return result(`action=logs runId=${params.runId}\n${text}`, {
          action: "logs",
          result: "ok",
          runId: params.runId,
          path,
        });
      }

      if (params.action === "save") {
        const storage = options.getStorage?.();
        if (!storage) {
          return controlError(params.action, params.runId ?? "", "saved workflow storage is not configured", ["list"]);
        }
        const outcome = saveRunAsTemplate(manager, storage, params.runId, params.saveName ?? "");
        if (!outcome) return controlError(params.action, params.runId ?? "",
          params.runId ? "this run has no script to save" : "no run with a script to save", ["list"]);
        const { saved, runId } = outcome;
        if (!saved) return controlError(params.action, runId, outcome.error, ["list"]);
        return result(
          `action=save result=ok name=${saved.name} from=${runId}\n可用 workflow 工具的 name 参数执行`,
          { action: "save", result: "ok", runId, saved },
        );
      }

      // 其余动作都需要 runId，直接调用 execute 也不能省略。
      if (!params.runId) return controlError(params.action, "", "runId is required for this action", ["list"]);
      const { runId, action } = params;
      if (action === "status") {
        const run = runRecord(manager, runId);
        if (!run) return controlError(action, runId, "run not found", ["list"]);
        const summary = summarizeRun(manager, run);
        return result(`action=status result=ok ${formatRun(summary)}`, { action, result: "ok", run: summary });
      }
      const scope = params.scope;
      const changesWork = action === "recover" && scope !== "agent" &&
        (params.destination === "new" || params.fromStart || params.callId);
      void changesWork;
      const operation = action === "recover" && !runRecord(manager, runId) ? { kind: "rejected", reason: "NOT_FOUND" } as const
        : action === "recover" ? await manager.recoverRun(runId, {
            destination: params.destination, fromStart: params.fromStart, callId: params.callId, scope, actor: "agent",
          })
          : manager.control(action === "stop" && scope === "agent" ? "agentStop" : action, runId, params.callId);
      return result(`action=${action} ${lifecycleMessage(operation)}`, {
        action, runId, operation, result: operation.kind === "accepted" ? "accepted" : operation.kind,
      });
    },
  });
}

function normalizeInput(value: unknown): WorkflowControlInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("workflow_control requires an object argument");
  }
  const input = value as Record<string, unknown>;
  const actions = new Set(["list", "status", "stop", "recover", "delete", "logs", "save"]);
  if (typeof input.action !== "string" || !actions.has(input.action)) {
    throw new Error("workflow_control requires action: list|status|stop|recover|delete|logs|save");
  }
  const allowedKeys = input.action === "list" ? new Set(["action"])
    : input.action === "logs" ? new Set(["action", "runId", "lines"])
    : input.action === "save" ? new Set(["action", "runId", "saveName"])
    : input.action === "recover" ? new Set(["action", "runId", "scope", "callId", "destination", "fromStart"])
    : input.action === "stop" ? new Set(["action", "runId", "scope", "callId"]) : new Set(["action", "runId"]);
  if (input.scope !== undefined && input.scope !== "agent") throw new Error("invalid scope");
  if (input.callId !== undefined && (typeof input.callId !== "string" || !input.callId.trim())) throw new Error("invalid callId");
  if (input.scope === "agent" && (!input.callId || input.fromStart || input.destination === "new")) throw new Error("agent scope requires an in-place callId");
  if (input.action === "stop" && input.callId && input.scope !== "agent") throw new Error("stop with callId requires scope=agent");
  if (input.fromStart !== undefined && (input.fromStart !== true || input.callId)) throw new Error("fromStart and callId are exclusive");
  if (input.destination !== undefined && input.destination !== "current" && input.destination !== "new") throw new Error("invalid destination");
  const extraKey = Object.keys(input).find((key) => !allowedKeys.has(key));
  if (extraKey) throw new Error(`workflow_control action "${input.action}" does not accept ${extraKey}`);

  const runIdOptional = input.action === "list" || input.action === "save";
  if (!runIdOptional && (typeof input.runId !== "string" || !input.runId.trim())) {
    throw new Error(`workflow_control action "${input.action}" requires runId`);
  }
  if (input.action === "save" && (typeof input.saveName !== "string" || !input.saveName.trim())) {
    throw new Error('workflow_control action "save" requires a non-empty saveName');
  }
  if (input.action === "logs" && Object.hasOwn(input, "lines")) {
    if (typeof input.lines !== "number" || !Number.isInteger(input.lines) || input.lines < 1) {
      throw new Error('workflow_control action "logs" requires lines to be a positive integer');
    }
  }
  return input as WorkflowControlInput;
}


function result(text: string, details: Record<string, unknown>): ControlResult {
  return { content: [{ type: "text", text }], details };
}

function controlError(action: string, runId: string, message: string, allowed: string[]): ControlResult {
  return result(
    `action=${action} result=error runId=${runId} error=${message} allowed=${allowed.join(",") || "none"}`,
    { action, result: "error", runId, error: message, allowedActions: allowed },
  );
}


function summarizeRun(manager: WorkflowManager, run: PersistedRunState): WorkflowControlRunDetails {
  const live = currentExecution(run, manager.getRun(run.runId))?.snapshot;
  // 非 live：计数与用量直接取索引头摘要，不加载运行历史。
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
        paused: summary.paused,
      };
  const liveUsage = tokenFigures(live?.tokenUsage);
  const persistedUsage = tokenFigures(run.tokenUsage);
  const agentUsage = live ? aggregateAgentUsage(agents) : summary.usage;
  return {
    runId: run.runId,
    workflowName: live?.name ?? run.workflowName,
    status: run.status,
    executionSeq: executionSeqOf(run),
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
    ...(run.settlementBlocked ? { settlementBlocked: run.settlementBlocked } : {}),
    ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
    ...(run.recoveryCallId ? { recoveryCallId: run.recoveryCallId } : {}),
    ...(run.stopRequested ? { stopRequested: true as const } : {}),
    phase: live?.currentPhase ?? run.currentPhase ?? null,
    counts,
    activeLabels: live
      ? agents.filter((agent) => agent.status === "running").map((agent) => agent.label)
      : summary.activeLabels,
    tokenTotal: Math.max(
      liveUsage.fresh + liveUsage.cacheRead,
      persistedUsage.fresh + persistedUsage.cacheRead,
      agentUsage.fresh + agentUsage.cacheRead,
    ),
    // 三个来源任一为估算即标记整行——与 tokenTotal 取三者最大值同一判定方式，
    // 而不能只看被选中的那一份（Math.max 无法反映哪一份胜出）。
    tokenTotalEstimated: liveUsage.estimated || persistedUsage.estimated || agentUsage.estimated,
  };
}

/** 只去掉 `active`（running|queued 的合计数）。 */
function countAgents(agents: readonly { status?: string }[]): WorkflowControlRunDetails["counts"] {
  const { active: _active, ...counts } = tallyAgentStatuses(agents);
  return counts;
}

function formatRun(run: WorkflowControlRunDetails): string {
  const active = run.activeLabels.join(",") || "-";
  const outcome = `${run.pauseReason ? ` pauseReason=${run.pauseReason}` : ""}${run.errorCode ? ` errorCode=${run.errorCode}` : ""}${run.recoveryCallId ? ` recoveryCallId=${run.recoveryCallId}` : ""}${run.settlementBlocked ? ` settlement=blocked:${run.settlementBlocked.reason} pendingCalls=${run.settlementBlocked.pendingCalls}` : ""}`;
  return `runId=${run.runId} name=${quote(run.workflowName)} status=${run.status}${outcome} phase=${quote(run.phase ?? "-")} total=${run.counts.total} done=${run.counts.done} running=${run.counts.running} queued=${run.counts.queued} error=${run.counts.error} skipped=${run.counts.skipped} paused=${run.counts.paused} active=${quote(active)} tokens=${run.tokenTotalEstimated ? "~" : ""}${run.tokenTotal}`;
}

function quote(value: string): string {
  return JSON.stringify(value);
}
