import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { BUILTIN_WORKFLOW_NAMES, resolveWorkflowInvocation } from "../../patterns/builtin.js";
import {
  createToolUpdateWorkflowDisplay,
  fmtCost,
  fmtFull,
  fmtTokenSegment,
  renderWorkflowText,
  tokenFigures,
} from "../../ui/display/index.js";
import { createWorkflowSnapshot, recomputeWorkflowSnapshot, type WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { WorkflowError, WorkflowErrorCode } from "../../infra/runtime/errors.js";
import { parseWorkflowScript, type WorkflowRunResult } from "../../index.js";
import { WorkflowManager } from "../../manager/index.js";
import { runRecord } from "../../manager/lookup.js";
import { lifecycleMessage } from "../../manager/lifecycle.js";
import { createWorkflowStorage, type WorkflowStorage } from "../../infra/persistence/saved.js";
import { loadWorkflowSettings } from "../../infra/persistence/settings.js";

/**
 * 只作为**补充**渠道。宿主只把 declared 工具的 guideline 拼进系统提示
 * （Pi 宿主内部 `resources/system-prompt.ts` 的 `buildRules(declaredTools, …)`），而本扩展以
 * `exposure: "deferred"` 注册：有 `tool_search` 时工具不在声明集里，这段文字就不会出现。
 * 因此 `saved/` 边界的主渠道是 `name` 参数的 schema 描述与 `workflow-patterns` 技能。
 *
 * 但这里仍要自包含：codemode 会把 guideline 内联进自己的描述，那条路径上工具本身并未
 * 声明，schema 不在上下文里，写「见 schema」会指向一个到不了的地方。
 */
export const WORKFLOW_GATE_GUIDELINE =
  "/goal advances a goal: a statement of the objective plus an optional plain Markdown plan document the model keeps only when the task needs one. workflow is an ordinary tool — call it whenever delegating is useful, whatever the goal state. " +
  "saved/ holds saved workflows: only a save action creates a saved workflow. A manually placed JSON file does not resolve by `name`, never registers a slash command, and does not shadow a built-in. Ask the user before saving a template. Run saved templates by passing `name` and `args`.";
const workflowToolSchema = Type.Object({
  script: Type.Optional(
    Type.String({
      description: [
        "Start an inline workflow with plain JavaScript (no Markdown fences), instead of `name`. The inline script is kept with the run record, not written to saved/.",
        "The first line declares: export const meta = { name: 'short_snake_case', description: 'non-empty description' }. Add phases: ['Scan', { title: 'Analyze' }] only when the workflow has named phases (string shorthand or { title }), and list only the phases actually used. The first declared phase is the default. Enter each later phase in order with await phase('exact title'), or with the same title in an agent's phase option. Settle the preceding phase's work successfully before advancing.",
        "Use `await workflow(savedNameOrScript, childArgs)` to run a saved workflow or an inline script body. An unknown name throws and built-in names are not resolved here. Nesting is one level deep and shares the parent run's concurrency, agent, and token limits.",
        "Optional quality helpers: verify(), judgePanel(), loopUntilDry(), completenessCheck().",
        "Optional control helpers: retry(), gate(); budget provides total, spent(), remaining(), costTotal, spentCost(), remainingCost(); phase('name', { budget: N }) sets a per-phase token limit.",
        "Optional `agentType` selects a named user/project definition that can bind tools, model, and role instructions; use it only when the context gives its name and purpose. Unknown, empty, or whitespace-only names throw AGENT_TYPE_NOT_FOUND (no silent default); omit keeps default tools/model. The model bound by that definition overrides `tier`, and an explicit `model` overrides both.",
        "Only plain JavaScript is supported: import, require(), filesystem modules, Date.now(), Math.random(), new Date() are all unavailable.",
        "Available API: phase('name'), agent(prompt, opts), parallel(array of functions), pipeline(items, ...stages), log(message), args, cwd, process.cwd(), budget. Foreground calls (`background: false`) reject an inline completion with no subagents.",
        "parallel() takes functions rather than Promises and returns results in input order: await parallel(items.map(item => () => agent(...))).",
        "pipeline(items, ...stages) runs each stage over every item in sequence, advancing items concurrently; each stage receives (previousValue, originalItem, index).",
      ].join(" "),
    }),
  ),
  name: Type.Optional(
    Type.String({
      description:
        "Run a saved or built-in workflow by name (instead of `script`); pass its parameters in `args`." +
        `Built-in workflows: ${BUILTIN_WORKFLOW_NAMES.join(", ")} — see the workflow-patterns skill for each built-in's parameters.` +
        "When a saved workflow has the same name, the saved one takes precedence. Cannot be combined with script or reattachFromRunId." +
        "Only a save action creates a saved workflow (workflow_control action=save). A JSON file placed in saved/ is not one: it never registers as a slash command, does not resolve by `name`, and does not shadow a built-in. To run a script you authored, pass `script`.",
    }),
  ),
  args: Type.Optional(
    // 必须是显式类型化的对象 schema，而非 Type.Any()。Type.Any() 编译出的 schema
    // 完全没有 "type" 关键字（只有 `{ description }`），实践中至少有一个 MCP/工具
    // 调用桥接不把无类型属性当作“接受任意 JSON 值”——它会在处理器看到之前强制转换/
    // 扁平化，于是 `args.scope` 等字段到达时是 `undefined`，所有需要 args 字段的内置
    // 模式都会校验失败，无论调用方实际发送了什么。每个内置模式的 `args` 在顶层都是
    // JSON 对象，因此声明 `type: "object"` 无损且修复了转换。Type.Unsafe 使生成的
    // schema 保持最小（不含 `properties`/`additionalProperties` 样板——JSON Schema
    // 默认已允许附加属性），以保持在提供方可见的工具定义字节预算之内。
    Type.Unsafe<Record<string, unknown>>({
      type: "object",
      description: "Optional JSON passed to the workflow script and exposed as the global `args`.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Default true: return the run ID immediately and deliver the result when the run completes. Set to false only for short work that needs an inline result; after two minutes of foreground waiting, the same run continues in the background without restarting.",
    }),
  ),
  maxAgents: Type.Optional(
    Type.Number({
      description:
        "Maximum number of agents (default 1000, a safety cap). Counting: verify = reviewers, judgePanel = items × judges, completenessCheck = 1. Retries do not add slots. Set a lower value for dynamic fan-out; large-scale fan-out requires explicit user intent.",
    }),
  ),
  concurrency: Type.Optional(
    Type.Number({
      description:
        "Maximum number of concurrent agents for this run (bounded by the runtime cap). Set it when provider/transport stability matters.",
    }),
  ),
  agentRetries: Type.Optional(
    Type.Number({
      description:
        "Retry limit for eligible failures before an attempt may have started. Timeouts, transient connection failures and empty output do not authorize repeating a started attempt. Default 0, unless configured otherwise.",
    }),
  ),
  agentTimeoutMs: Type.Optional(
    Type.Number({
      description:
        "Timeout for a single agent (milliseconds). When omitted, the configured `defaultAgentTimeoutMs` is used; if not configured, there is no hard timeout. Set it only when the user asks for a time limit.",
    }),
  ),
  tokenBudget: Type.Optional(
    Type.Number({
      description:
        "Optional soft maxTokens cap on tokenUsage.total (must be proposed by the user; do not set it yourself). Do not set `tokenBudget` unless the user explicitly gives a budget or asks you to choose one, and do not infer it from task size. When omitted, the configured `defaultTokenBudget` is used; if not configured, spending is unlimited. Once the cap is reached, further `agent()` calls are blocked; already-concurrent tasks may overspend.",
    }),
  ),
  costBudget: Type.Optional(
    Type.Number({
      description:
        "Optional soft run-level cost cap on tokenUsage.cost (must be proposed by the user; do not set it yourself). Same soft pre-call semantics as tokenBudget; exhausted throws COST_BUDGET_EXHAUSTED. When omitted, cost is unlimited. Already-concurrent tasks may overspend.",
    }),
  ),
  reattachFromRunId: Type.Optional(
    Type.String({
      description: [
        "Reattach a previous run with the same script and global arguments to replay its verified prefix.",
        "Do not supply a changed definition. Always runs in the background. For a rerun use workflow_control action=recover with an explicit callId or fromStart (an explicit callId or fromStart is required)."
      ].join(" "),
    }),
  ),
  replayPolicy: Type.Optional(
    Type.Union([Type.Literal("prefix"), Type.Literal("replay-completed")], {
      description:
        "Replay policy, only with reattachFromRunId. Managed reattach uses prefix when a closed independent window cannot be proved. A replay miss does not grant permission to repeat external work.",
    }),
  ),
  forceLiveFromCallId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Deprecated: with reattachFromRunId this is an explicit rerun request, not confirmation. Prefer workflow_control action=recover with callId.",
    }),
  ),
});

/**
 * 代码模式在声明了 outputSchema 时读 structuredContent。钉住的类型还没有这两个字段，
 * 用展开和 Object.assign 绕过多余属性检查。模型看到的 content 不变。
 */
const workflowOutputSchema = Type.Object({
  runId: Type.String(),
  status: Type.Union([Type.Literal("started"), Type.Literal("reattached"), Type.Literal("rerun"), Type.Literal("completed"), Type.Literal("confirmation-required"), Type.Literal("rejected"), Type.Literal("fault")]),
  operation: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
});

function withStructuredContent<T extends object>(result: T, structuredContent: unknown): T {
  return Object.assign(result, { structuredContent });
}

/**
 * 工具入参类型直接从 `workflowToolSchema` 派生：模型看到的 wire format 与处理器读到的
 * 形状不可能分叉。手写一份平行接口会需要同步修改三处（schema、这个接口、下面两处 manager
 * 并发分发），而漏改不报错。
 */
export type WorkflowToolInput = Static<typeof workflowToolSchema>;

export interface WorkflowToolOptions {
  cwd?: string;
  concurrency?: number;
  /** 共享管理器；后台运行可在 `/workflows` 里查看和控制。 */
  manager?: WorkflowManager;
  /**
   * 实时管理器访问器。当扩展可能在 session_start 后替换管理器时（跨项目 reattach），
   * 优先于闭包捕获的 `manager`。回退到 `manager` / 新构造的默认实例。
   */
  getManager?: () => WorkflowManager;
  /** 共享的已保存 workflow 存储。 */
  storage?: WorkflowStorage;
  /** 实时存储访问器，理由与 getManager 相同。 */
  getStorage?: () => WorkflowStorage;
  /** 用于名称解析 / 设置的实时项目 cwd。 */
  getCwd?: () => string;
  /** 此工具创建的运行的默认每 agent 超时。null 表示无硬超时。 */
  defaultAgentTimeoutMs?: number | null;
  /** 未传工具级并发时的默认最大并发 agent 数。 */
  defaultConcurrency?: number;
  /** 非致命 agent 失败后的默认重试次数。 */
  defaultAgentRetries?: number;
  /** 宿主注入的前台等待窗口；不是工作流或 Agent 的执行时限。 */
  foregroundWaitMs?: number;
}

/**
 * 工具执行期从宿主拿到的最小上下文。
 *
 * 三件事：`ui.confirm`（脚本漂移确实）、`hasUI`（能不能弹框）、`sessionManager`
 * （读会话条目判断是不是规划模式拉起的调用）。只声明用到的部分。
 */
interface ToolHostContext {
  hasUI?: boolean;
  ui?: { confirm?: (title: string, body: string) => Promise<boolean> | boolean };
  sessionManager?: { getBranch?(): readonly unknown[]; getEntries?(): readonly unknown[] };
}

export function createWorkflowTool(options: WorkflowToolOptions = {}): ToolDefinition<typeof workflowToolSchema, any> {
  const foregroundWaitMs = options.foregroundWaitMs ?? 120_000;
  const fallbackCwd = options.cwd ?? process.cwd();
  const fallbackStorage = options.storage ?? createWorkflowStorage(fallbackCwd);
  const defaults = resolveWorkflowToolDefaults(options, fallbackCwd);
  // 惰性构造：WorkflowManager 的构造器会扫描 cwd 下的运行存储，并在 reattach 陈旧运行时重写它。
  // 只需要工具 schema 与 description 的调用方（上下文测量、release gate）不能顺带改动开发者
  // 真实的全局运行存储。
  let fallbackManager: WorkflowManager | undefined;
  const getManager = () => {
    const provided = options.getManager?.() ?? options.manager;
    if (provided) return provided;
    if (!fallbackManager) {
      fallbackManager = new WorkflowManager({
        // 绑定到工厂创建时的 cwd，而不是在 execute 时重读 process.cwd()，否则会与
        // fallbackStorage 指向不同的目录。
        cwd: options.cwd ?? fallbackCwd,
        concurrency: defaults.concurrency,
        loadSavedWorkflow: (name: string) => fallbackStorage.load(name)?.script,
        defaultAgentTimeoutMs: defaults.agentTimeoutMs,
        defaultAgentRetries: defaults.agentRetries,
      });
    }
    return fallbackManager;
  };
  const getStorage = () => options.getStorage?.() ?? fallbackStorage;
  const getCwd = () => options.getCwd?.() ?? fallbackCwd;

  return defineTool({
    name: "workflow",
    label: "Workflow",
    description:
      "Orchestrate work: start a saved or built-in workflow by `name`, run an inline `script`, or continue with `reattachFromRunId`. Call it whenever delegating is useful. Delegate via agent()/parallel()/pipeline().",
    promptSnippet:
      "Delegate substantive independent or staged work to subagents via a JavaScript workflow; parallel()/pipeline() optional",
    get promptGuidelines() {
      return [WORKFLOW_GATE_GUIDELINE];
    },
    parameters: workflowToolSchema,
    ...{ outputSchema: workflowOutputSchema },
    prepareArguments(args) {
      return normalizeWorkflowToolArgs(args);
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const manager = getManager();
      const storage = getStorage();
      const cwd = getCwd();
      const host = ctx as ToolHostContext | undefined;
      if (params.reattachFromRunId) {
        if (params.name) throw new Error("workflow: `name` cannot be combined with `reattachFromRunId`.");
        const runId = params.reattachFromRunId;
        const definition = { script: params.script, args: params.args };
        const cut = params.forceLiveFromCallId;
        const source = runRecord(manager, runId);
        const outcome = !source ? { kind: "rejected", reason: "NOT_FOUND" } as const
          : source.pauseReason === "manual_stop" || source.stopRequested
          ? { kind: "rejected", reason: "INVALID_STATE" } as const
          : cut
          ? await manager.rerun(runId, { ...definition, actor: "agent", maxAgents: params.maxAgents, forceLiveFrom: { callId: cut } },
            host?.hasUI && host.ui?.confirm ? async (request) => Boolean(await host.ui!.confirm!("Workflow rerun", request.message)) : undefined)
          : await manager.reattachRun(runId, { actor: "agent", expectedDefinition: definition, maxAgents: params.maxAgents, replayPolicy: params.replayPolicy });
        const status = outcome.kind === "accepted" ? outcome.value.action === "rerun" ? "rerun" : "reattached" : outcome.kind;
        return withStructuredContent({
          content: [{ type: "text", text: lifecycleMessage(outcome) }],
          details: { runId, operation: outcome, ...(outcome.kind === "accepted" ? { background: true, resumedFrom: runId } : {}) },
        }, { runId, status, operation: outcome });
      }
      // `name` 通过与内置斜杠命令和已保存 workflow 命令相同的注册表解析（见
      // workflow/patterns/builtin.ts / persistence/saved.ts）：冲突时该项目/用户已保存的同名
      // workflow 优先，否则使用精选的内置模式之一。这使模型可按名称调用精选模式，
      // 而无须从头编写等价脚本（对需要特定工具的模式，正确的执行上下文——如
      // deep-research 的 web 工具——也会一并携带）。
      let invocationTools: ToolDefinition[] | undefined;
      let invocationToolset: string | undefined;
      let script: string;
      if (params.name) {
        if (params.script) {
          throw new Error(
            "workflow: `name` cannot be combined with `script` — `name` picks a saved or built-in workflow, so a supplied `script` would be silently ignored.",
          );
        }
        const resolved = resolveWorkflowInvocation(params.name, params.args, { storage, cwd });
        if (!resolved) {
          throw new Error(
            `workflow: no saved or built-in workflow named "${params.name}". Built-in names: ${BUILTIN_WORKFLOW_NAMES.join(", ")}.`,
          );
        }
        script = resolved.script.trim();
        invocationTools = resolved.tools;
        invocationToolset = resolved.toolset;
      } else {
        if (!params.script) throw new Error("workflow requires either `script` or `name`");
        script = params.script.trim();
      }
      const parsed = parseWorkflowScript(script);

      if (params.replayPolicy !== undefined) throw new Error("workflow: `replayPolicy` only applies together with `reattachFromRunId`.");
      if (params.forceLiveFromCallId !== undefined) throw new Error("workflow: `forceLiveFromCallId` only applies together with `reattachFromRunId`.");

      // 模型传来的配置项与本次解析出的工具集：同一份视图由两个入口共用。若两处各写一份，
      // 新增一个配置项时很容易只改一边（与 manager/persist.ts 的标量清单属于同一类缺陷）。
      const knobOptions = {
        maxAgents: params.maxAgents,
        concurrency: params.concurrency,
        agentRetries: params.agentRetries,
        agentTimeoutMs: params.agentTimeoutMs,
        tokenBudget: params.tokenBudget,
        costBudget: params.costBudget,
        tools: invocationTools,
        toolset: invocationToolset,
      };

      // 后台执行是默认：立即返回，使回合结束、用户不被阻塞，运行完成时结果回传到对话
      // （见 installResultDelivery）。只有显式的 `background: false` 才阻塞等待内联结果。
      if (params.background ?? true) {
        const { runId } = manager.startInBackground(script, params.args, knobOptions);
        return withStructuredContent(
          {
            content: [{ type: "text", text: backgroundStartedText(parsed.meta.name, runId) }],
            details: { runId, background: true },
          },
          { runId, status: "started" },
        );
      }

      // 短任务内联返回；长任务交回宿主输入，不重启或取消原 Run。
      let snapshot: WorkflowSnapshot = createWorkflowSnapshot(parsed.meta);
      const display = createToolUpdateWorkflowDisplay(onUpdate, undefined, {
        key: "workflow",
        streamToolUpdates: true,
        maxAgents: 4,
        showResultPreviews: false,
      });

      // 合并进度渲染的状态（见下方 onProgress）。
      let latestProgress: WorkflowSnapshot | undefined;
      let progressRenderTimer: ReturnType<typeof setTimeout> | undefined;
      const flushProgress = () => {
        if (progressRenderTimer) {
          clearTimeout(progressRenderTimer);
          progressRenderTimer = undefined;
          if (latestProgress) {
            snapshot = recomputeWorkflowSnapshot(latestProgress);
            display.update(snapshot); // 最后一帧不得滞后 100ms
          }
        }
      };

      const foregroundAbort = new AbortController();
      const forwardAbort = () => foregroundAbort.abort(signal?.reason);
      if (signal?.aborted) forwardAbort();
      else signal?.addEventListener("abort", forwardAbort, { once: true });
      let waiting = true;
      let runId: string | undefined;
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      let result: WorkflowRunResult | string;
      try {
        const execution = manager.runSync(script, params.args, {
          ...knobOptions,
          externalSignal: foregroundAbort.signal,
          onStarted(id) { runId = id; },
          onProgress(live) {
            if (!waiting) return;
            // 高频进度只在前台合并渲染；交接后由普通运行面板接管。
            latestProgress = live;
            if (!progressRenderTimer) {
              progressRenderTimer = setTimeout(() => {
                progressRenderTimer = undefined;
                if (latestProgress) {
                  snapshot = recomputeWorkflowSnapshot(latestProgress);
                  display.update(snapshot);
                }
              }, 100);
            }
          },
        });
        const handoff = new Promise<string>((resolve) => {
          waitTimer = setTimeout(() => {
            if (!foregroundAbort.signal.aborted && runId && manager.continueInBackground(runId)) {
              // 不再把前台回合结束的信号转发给已交接的独立运行。
              signal?.removeEventListener("abort", forwardAbort);
              waiting = false;
              resolve(runId);
            }
          }, foregroundWaitMs);
        });
        result = await Promise.race([execution, handoff]);
      } catch (error) {
        flushProgress();
        if (foregroundAbort.signal.aborted || (error instanceof WorkflowError && error.code === WorkflowErrorCode.WORKFLOW_ABORTED)) {
          for (const agent of snapshot.agents) {
            if (agent.status === "running") {
              agent.status = "skipped";
              agent.error = "aborted";
            }
          }
          snapshot = recomputeWorkflowSnapshot(snapshot);
          display.complete(snapshot);
        }
        throw error;
      } finally {
        waiting = false;
        if (waitTimer !== undefined) clearTimeout(waitTimer);
        signal?.removeEventListener("abort", forwardAbort);
      }
      if (typeof result === "string") {
        if (progressRenderTimer) clearTimeout(progressRenderTimer);
        return withStructuredContent({
          content: [{ type: "text", text: `前台等待时间已到；同一运行 ${result} 仍在后台继续，完成后会回传结果。无需重跑，可用 /workflows status ${result} 查看。` }],
          details: { runId: result, background: true, foregroundWaitExpired: true },
        }, { runId: result, status: "started" });
      }

      flushProgress(); // 任何出口都不得残留游移计时器，含此处的 throw
      if (result.agentCount === 0) {
        throw new Error(
          "This foreground workflow must call agent() at least once to return an inline result.",
        );
      }

      snapshot.result = result.result;
      snapshot.durationMs = result.durationMs;
      snapshot = recomputeWorkflowSnapshot(snapshot);
      display.complete(snapshot);

      // 格式化 token 用量（提供商报告成本时包含成本）
      const tokenSegment = fmtTokenSegment(tokenFigures(result.tokenUsage), fmtFull);
      const tokenInfo = tokenSegment
        ? `\n\nToken usage: ${tokenSegment}${result.tokenUsage?.cost ? ` (${fmtCost(result.tokenUsage.cost)})` : ""}`
        : "";

      const formattedResult =
        result.result !== undefined ? `\n\`\`\`json\n${JSON.stringify(result.result, null, 2)}\n\`\`\`` : "";

      return withStructuredContent(
        {
          content: [
            {
              type: "text",
              text: `Workflow **${result.meta.name}** completed with **${result.agentCount}** agent(s).${tokenInfo}\n\n## Result${formattedResult}\n\n${reviseHint(result.runId)}`,
            },
          ],
          details: {
            ...snapshot,
            meta: result.meta,
            phases: result.phases,
            logs: result.logs,
            result: result.result,
            durationMs: result.durationMs,
            tokenUsage: result.tokenUsage,
            runId: result.runId,
          },
        },
        { runId: result.runId, status: "completed", result: result.result },
      );
    },
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("workflow")), 0, 0);
    },
    renderResult(result, { isPartial }, theme) {
      const snapshot = result.details as WorkflowSnapshot | undefined;
      if (snapshot?.name) {
        return new Text(renderWorkflowText(snapshot, !isPartial), 0, 0);
      }
      // 回退：去除 markdown 语法，避免 TUI 显示原始星号/井号。
      // `content` 字段面向 LLM（保留 markdown），但 TUI 渲染器（Text 组件）
      // 按字面显示文本——因此在此去除 markdown。
      const text = result.content?.[0];
      const raw = text?.type === "text" ? text.text : theme.fg("muted", "workflow");
      const clean = raw
        .replace(/\*\*/g, "")
        .replace(/```[a-z]*\n/g, "")
        .replace(/```/g, "")
        .replace(/^##+\s*/gm, "")
        .trim();
      return new Text(clean || theme.fg("muted", "workflow"), 0, 0);
    },
  });
}

function resolveWorkflowToolDefaults(
  options: WorkflowToolOptions,
  cwd: string,
): { agentTimeoutMs: number | null; concurrency?: number; agentRetries: number } {
  const settings = loadWorkflowSettings({ cwd });
  return {
    agentTimeoutMs:
      options.defaultAgentTimeoutMs !== undefined
        ? options.defaultAgentTimeoutMs
        : (settings.defaultAgentTimeoutMs ?? null),
    concurrency: options.defaultConcurrency ?? options.concurrency ?? settings.defaultConcurrency,
    agentRetries: options.defaultAgentRetries ?? settings.defaultAgentRetries ?? 0,
  };
}

/**
 * workflow 在后台启动时返回的工具结果。它既告知模型，又指示其安抚用户：运行会自行
 * 继续，完成时对话自动收到通知，因此用户只需在此等待（或处理其他事情）。
 */
export function backgroundStartedText(name: string, runId: string): string {
  return [
    `Workflow "${name}" started in the background.`,
    `Run ID: ${runId}`,
    "It keeps running on its own. When it finishes, the result is delivered back",
    "here and the conversation continues automatically — the user does not need to",
    "do anything. Tell the user they can simply wait here for it to finish (it will",
    "resume the conversation by itself), or keep chatting / working on other things",
    "in the meantime; either way the result will come back to this conversation.",
    `They can also track or cancel it with /workflows status ${runId} or /workflows stop ${runId}.`,
    reviseHint(runId),
  ].join("\n");
}

/**
 * 向模型说明：可用编辑后的脚本 reattach 已完成或进行中运行的迭代，而无须重跑整个
 * workflow 的单行提示。未改动的 agent() 调用从日志（缓存）重放，只有编辑/新增的
 * 才会重跑，无可引用的 runId 时省略。
 */
export function reviseHint(runId: string | undefined): string {
  if (!runId) return "";
  return `To resume without losing eligible cached results, re-call workflow with reattachFromRunId="${runId}" and the original script and arguments. Editing the definition requires a root rerun.`;
}

function normalizeWorkflowToolArgs(args: unknown): WorkflowToolInput {
  if (!args || typeof args !== "object")
    throw new Error("workflow requires an object argument with a `script` string or a `name`");
  const value = args as Record<string, unknown>;
  // `name` 在 execute() 时解析已保存/内置 workflow，因此这里 `script` 可选——但若
  // 存在，仍必须是字符串（与下方仅脚本路径的要求相同），这样在 `name` 旁传入畸形
  // `script` 的调用方会得到清晰错误，而非被静默丢弃。
  if (typeof value.name === "string" && value.name.trim()) {
    if (value.script !== undefined && typeof value.script !== "string") {
      throw new Error("workflow's `script` must be a string when provided alongside `name`");
    }
    return {
      ...value,
      name: value.name.trim(),
      script: typeof value.script === "string" ? value.script.trim() : undefined,
    } as WorkflowToolInput;
  }
  if (typeof value.reattachFromRunId === "string" && value.reattachFromRunId.trim() && value.script === undefined) return value as WorkflowToolInput;
  if (typeof value.script !== "string") throw new Error("workflow requires either `script` or `name` to be a string");
  return { ...value, script: value.script.trim() } as WorkflowToolInput;
}
