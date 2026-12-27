/**
 * `/workflows` 斜杠命令：人保留的最小面——查看运行、手动停止、清理残留与两项设置。
 * 启动、续跑、保存、删除等动作由模型用 `workflow` / `workflow_control` 工具执行；
 * 目标由 `/goal` 管理，不在此处分发。本命令与扩展中唯一的 WorkflowManager 共用同一实例。
 *
 * 子命令目录、帮助文案、参数解析与补全在 `workflows-catalog.ts`，本文件只做接线。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  fmtFull,
  fmtTokenSegment,
  renderWorkflowText,
  statusGlyph,
  tokenFigures,
} from "../../ui/display/index.js";
import { formatAgentBoundary, formatRunBoundary } from "../../ui/display/execution-boundary.js";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { runSummary, type PersistedRunState } from "../../infra/persistence/run.js";
import { workflowProjectPaths } from "../../infra/persistence/layout.js";
import { readLogTail, runLogPath } from "../../infra/persistence/run-log.js";
import { openWorkflowModels } from "./models.js";
import { handleWorkflowProgress } from "./progress.js";
import type {WorkflowManager} from "../../manager/index.js";
import { lookupRun } from "../../manager/lookup.js";
import { recomputeWorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { lifecycleMessage } from "../../manager/lifecycle.js";
import {
  WORKFLOWS_COMMAND_ARGUMENT_HINT,
  formatWorkflowsHelp,
  formatWorkflowsUsageLine,
  getWorkflowsArgumentCompletions,
  parseWorkflowsSlashArgs,
  WORKFLOWS_COMMAND_DESCRIPTION,
  type WorkflowsCompletionSources,
} from "./workflows-catalog.js";
import { listDescription } from "./spec.js";
import { appendSlashOutput } from "../../../slash-output.js";



export interface WorkflowCommandOptions {
  /** 解析运行记录目录用的工作目录。 */
  cwd?: string;
  /** 实时 cwd 访问器。 */
  getCwd?: () => string;
  /** 实时管理器访问器，优先于闭包捕获的 manager。 */
  getManager?: () => WorkflowManager;
}

/** 针对共享管理器注册 `/workflows` 命令。幂等。 */
export function registerWorkflowCommands(
  pi: ExtensionAPI,
  manager: WorkflowManager | (() => WorkflowManager),
  opts: WorkflowCommandOptions = {},
): void {
  // 优先用 opts.getManager；否则第二个参数可以是 getter 或裸管理器，两种写法都认。
  const getManager = opts.getManager ?? (typeof manager === "function" ? manager : () => manager);
  const getCwd = () => opts.getCwd?.() ?? opts.cwd ?? process.cwd();

  // 第二层补全的数据源按调用时刻现算，不缓存（run 结束立刻可见）。
  // 候选项带状态与名称，避免只凭 runId 猜要控哪一个。
  const completionSources: WorkflowsCompletionSources = {
    runIds: () =>
      getManager()
        .listRuns()
        .map((run) => ({
          value: run.runId,
          description: `${statusGlyph(run.status)} ${run.workflowName} [${run.status}]`,
        })),
  };

  // 一律使用 registerCommand：Pi 宿主以 Map.set 覆盖已有条目。薄壳已经挂上同名桩，
  // hydrate 时必须覆盖 description 与 handler，否则 forwardSlashHandler 找不到真正的 handler。
  //
  // argumentHint：pi-tui SlashCommand / 内置命令的官方字段；扩展侧 RegisteredCommand
  // 类型未声明它，但 loader 仍会 `...options` 存下。interactive-mode 转补全时不拷贝，
  // 故 description 自带提示（`spec.ts` 的 `listDescription`）。
  pi.registerCommand(
    "workflows",
    {
      description: listDescription(WORKFLOWS_COMMAND_DESCRIPTION, WORKFLOWS_COMMAND_ARGUMENT_HINT),
      argumentHint: WORKFLOWS_COMMAND_ARGUMENT_HINT,
      getArgumentCompletions: (argumentPrefix: string) => getWorkflowsArgumentCompletions(argumentPrefix, completionSources),
      async handler(args: string, ctx: ExtensionCommandContext) {
        const manager = getManager();
        const intent = parseWorkflowsSlashArgs(args);
        const usage = formatWorkflowsUsageLine();
        // 命令回显走旁路条目：TUI 可见，但不是用户消息、也不进模型上下文。
        const print = (text: string) => appendSlashOutput(pi, "workflows", text);

        switch (intent.kind) {
          case "help": {
            await print(formatWorkflowsHelp());
            return;
          }
          case "default":
          case "list": {
            const runs = manager.listRuns();
            if (!runs.length) {
              await print("还没有运行记录。Workflow 由模型用 workflow 工具启动；用 /goal 处理目标。");
              return;
            }
            await print(["workflow 运行：", ...runs.map(summarizeRun), "", usage].join("\n"));
            return;
          }
          case "status": {
            const id = intent.id;
            if (!id) {
              ctx.ui.notify(usage, "warning");
              return;
            }
            // 一次性快照。运行中的实时进度由常驻任务面板显示，不需要在这里等。
            const { record: run, live: managed } = lookupRun(manager, id);
            if (!run) return ctx.ui.notify(`不存在 workflow 运行 "${id}"`, "error");
            const view = managed?.snapshot ?? run;
            const agents = view.agents;
            const blocked = managed ? managed.settlementBlocked : run.settlementBlocked;
            const text = managed
              ? renderWorkflowText(recomputeWorkflowSnapshot(managed.snapshot), managed.status)
              : renderPersistedStatus(run, agents);
            await print([
              text, formatRunBoundary(view.executionBoundary), ...agentBoundaryStatus(agents),
              blocked && `${managed ? "资源结算阻塞" : "上次记录"}：${blocked.pendingCalls} 个 Agent 尚未退出`,
              formatRunFiles(getCwd(), id),
            ].filter(Boolean).join("\n"));
            return;
          }
          case "models":
            if (ctx.mode !== "tui") return ctx.ui.notify("模型档位设置需要终端界面。", "warning");
            await openWorkflowModels(ctx);
            return;
          case "progress":
            await handleWorkflowProgress(pi, intent.args);
            return;
          case "stop": {
            const { id } = intent;
            if (!id) return ctx.ui.notify(usage, "warning");
            const outcome = manager.control("stop", id);
            ctx.ui.notify(lifecycleMessage(outcome), outcome.kind === "accepted" ? "info" : outcome.kind === "fault" ? "error" : "warning");
            return;
          }
          case "invalid":
            ctx.ui.notify(intent.reason, "warning");
            return;
          case "logs": {
            if (!intent.id) {
              ctx.ui.notify("用法：/workflows logs <id> [lines]", "warning");
              return;
            }
            const path = runLogPath(getCwd(), intent.id);
            if (!existsSync(path)) {
              ctx.ui.notify(`没有日志：${intent.id} 从未写过日志，或记录已被删除`, "warning");
              return;
            }
            await print(readLogTail(path, intent.lines));
            return;
          }
          case "unknown":
            ctx.ui.notify(`未知子命令 "${intent.sub}"。${usage}`, "warning");
        }
      },
    } as Parameters<ExtensionAPI["registerCommand"]>[1] & { argumentHint?: string },
  );
}

export function summarizeRun(run: PersistedRunState): string {
  const icon = statusGlyph(run.status);
  // 头部摘要：列表行不为计数去还原完整历史。
  const summary = runSummary(run);
  const segment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  const tokens = segment ? ` · ${segment}` : "";
  const wait = run.pauseReason === "recovery_confirmation" ? ` · 等待重跑确认${run.recoveryCallId ? ` (${run.recoveryCallId})` : ""}` : "";
  const blocked = run.settlementBlocked ? ` · 结算阻塞 (${run.settlementBlocked.pendingCalls} 个调用未退出)` : "";
  return `${icon} ${run.runId}  ${run.workflowName} [${run.status}] ${summary.done}/${summary.total} 个 agent${tokens}${wait}${blocked}`;
}
/** 该 run 的伴生文件路径（不读内容，只判断存在与大小）。 */
export function formatRunFiles(cwd: string, runId: string): string {
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const entries: [string, string][] = [
    ["日志", join(runsDir, `${runId}.log`)],
  ];
  const lines: string[] = [];
  for (const [label, path] of entries) {
    try {
      const stat = statSync(path);
      const size = stat.isDirectory() ? "目录" : `${stat.size} B`;
      lines.push(`  ${label}：${path}（${size}）`);
    } catch {
      // 不存在就不列：缺文件是常态，不是错误。
    }
  }
  return lines.length ? ["", "相关文件：", ...lines].join("\n") : "";
}

function agentBoundaryStatus(agents: PersistedRunState["agents"] | undefined): string[] {
  const rows = Array.isArray(agents) ? agents.filter((agent) => agent?.executionBoundary) : [];
  if (!rows.length) return ["Agent 边界：未知／无可核验的派发记录"];
  const lines = rows.slice(-3).flatMap((agent) => [
    `  ${agent.callId ?? `Agent #${agent.id}`}`,
    ...formatAgentBoundary(agent.executionBoundary).map((line) => `    ${line}`),
  ]);
  if (rows.length > 3) lines.push(`  另有 ${rows.length - 3} 条边界记录，可在 Agent 详情查看。`);
  return lines;
}

export function renderPersistedStatus(run: PersistedRunState, agents = run.agents): string {
  const lines = [`${statusGlyph(run.status)} ${run.workflowName}（${run.runId}）：${run.status}`];
  if (run.currentPhase) lines.push(`  阶段：${run.currentPhase}`);
  for (const agent of agents) {
    const icon = statusGlyph(agent.status);
    // 失败行带 callId，方便定位需要恢复的调用。
    const callId = agent.status === "error" && agent.callId ? ` · ${agent.callId}` : "";
    lines.push(`  ${icon} ${agent.label}${callId}`);
  }
  const tokenSegment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  if (tokenSegment) lines.push(`  token：${tokenSegment}`);
  if (run.durationMs) lines.push(`  耗时：${(run.durationMs / 1000).toFixed(1)}s`);
  const error = run.error;
  if (error) lines.push(`  错误：${error}`);
  return lines.join("\n");
}


