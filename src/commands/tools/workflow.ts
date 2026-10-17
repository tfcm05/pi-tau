import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { BUILTIN_WORKFLOW_NAMES, resolveWorkflowInvocation } from "../../workflow/patterns/builtin.js";
import { MAX_AGENTS_PER_RUN } from "../../infra/runtime/config.js";
import { createCheckpointConfirm, type CheckpointUiContext } from "./ui-confirm.js";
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
import { parseWorkflowScript, type WorkflowRunResult } from "../../workflow/index.js";
import { WorkflowManager } from "../../manager/index.js";
import { createWorkflowStorage, type WorkflowStorage } from "../../infra/persistence/saved.js";
import { loadWorkflowSettings } from "../../infra/persistence/settings.js";

export const WORKFLOW_GATE_GUIDELINE =
  "Three layers: /plan authors and edits scripts; workflow executes (approve→dispatch, or run by saved/builtin name / resume); saved is the named path. Inline `script` via the workflow tool is an execute-time reject when hasUI is true or omitted — use /plan then approve, or /workflows save then `name`. `name` (saved/builtin), `resumeFromRunId`, and plan dispatch are allowed. `/deep-research` is a separate slash. Nested `workflow(savedNameOrScript)` inside a running script is unchanged.";
const workflowToolSchema = Type.Object({
  script: Type.Optional(
    Type.String({
      description: [
        "The workflow script (plain JavaScript, without Markdown fences). Required when `name` is not provided. With UI (or when hasUI is omitted), inline script alone is rejected at execute time — author via /plan and approve, or /workflows save then pass `name`.",
        "The first line declares: export const meta = { name: 'short_snake_case', description: 'non-empty description' }. Add phases: ['Scan', { title: 'Analyze' }] only when the workflow has named phases (string shorthand or { title }), and list only the phases actually used. For multi-phase workflows, call phase('exact title') before the work of each phase, or set `phase` in the agent options.",
        "Use `await workflow(savedNameOrScript, childArgs)` to run a saved workflow or an inline script body. An unknown name throws and built-in names are not resolved here. Nesting is one level deep and shares the parent run's concurrency, agent, and token limits.",
        "Optional quality helpers: verify(), judgePanel(), loopUntilDry(), completenessCheck().",
        "Optional control helpers: retry(), gate(); budget provides total, spent(), remaining(), costTotal, spentCost(), remainingCost(); phase('name', { budget: N }) sets a per-phase token limit.",
        "Optional `agentType` selects a named user/project definition that can bind tools, model, and role instructions; use it only when the context gives its name and purpose. Unknown, empty, or whitespace-only names throw AGENT_TYPE_NOT_FOUND (no silent default); omit keeps default tools/model. The model bound by that definition overrides `tier`, and an explicit `model` overrides both.",
        "Only plain JavaScript is supported: import, require(), filesystem modules, Date.now(), Math.random(), new Date() are all unavailable.",
        "Available API: phase('name'), agent(prompt, opts), parallel(array of functions), pipeline(items, ...stages), log(message), args, cwd, process.cwd(), budget. A workflow must call agent() at least once.",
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
        "When a saved workflow has the same name, the saved one takes precedence. Cannot be combined with resumeFromRunId.",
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
        "Whether to run in the background. Default true: the tool returns the run ID immediately, the turn ends without blocking the user, and the result is delivered back to the conversation when the run completes. Set to false only when you need the result inline in this turn (the call blocks until the workflow finishes).",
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
        "Number of retries for recoverable agent failures (timeouts, connection failures, empty output, etc.). Default 0, unless configured otherwise.",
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
  resumeFromRunId: Type.Optional(
    Type.String({
      description: [
        "Resume a previous run with the given ID using an edited `script`, instead of starting a new run.",
        "Unchanged agent() calls replay from that run's cache; the first changed or newly added call onward re-runs (see resumeMode).",
        "Calls are matched by position: keep earlier successful calls unchanged and in the same order. Always runs in the background.",
      ].join(" "),
    }),
  ),
  resumeMode: Type.Optional(
    Type.Union([Type.Literal("prefix"), Type.Literal("replay-completed")], {
      description:
        "Replay policy, only together with resumeFromRunId. prefix (default): the first changed, new, or never-completed call and everything after it re-runs. replay-completed: a completed call also replays across a never-completed gap when both were dispatched in the same parallel() or pipeline() window; calls after an await, including workflow() children outside that window, still re-run, and a changed call still re-runs its suffix. The choice is stored on the run and kept on later resumes unless overridden. Shared-store and file results are not part of the call hash and can replay stale across a gap.",
    }),
  ),
  forceLiveFromCallId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Rerun from this callId (runId:callIndex): prefix may still replay; from this step onward force live. Only with resumeFromRunId. Mutually exclusive with forceLiveFromCheckpointId. Not HITL attach.",
    }),
  ),
  forceLiveFromCheckpointId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        "Rerun from a historical durable checkpoint anchor (not HITL attach). Only with resumeFromRunId. Mutually exclusive with forceLiveFromCallId.",
    }),
  ),
});

/**
 * 代码模式在声明了 outputSchema 时读 structuredContent。钉住的类型还没有这两个字段，
 * 用展开和 Object.assign 绕过多余属性检查。模型看到的 content 不变。
 */
const workflowOutputSchema = Type.Object({
  runId: Type.String(),
  status: Type.Union([Type.Literal("started"), Type.Literal("resumed"), Type.Literal("completed")]),
  result: Type.Optional(Type.Unknown()),
});

function withStructuredContent<T extends object>(result: T, structuredContent: unknown): T {
  return Object.assign(result, { structuredContent });
}

/**
 * 工具入参类型直接从 `workflowToolSchema` 派生：模型看到的 wire format 与处理器读到的
 * 形状不可能分叉。手抄一份平行接口就得同步改三处（schema、这个接口、下面两处 manager
 * 扇出），而漏改不报错。
 */
export type WorkflowToolInput = Static<typeof workflowToolSchema>;

export interface WorkflowToolOptions {
  cwd?: string;
  concurrency?: number;
  /** 共享管理器；后台运行可在 `/workflows` 里查看和控制。 */
  manager?: WorkflowManager;
  /**
   * 实时管理器访问器。当扩展可能在 session_start 后替换管理器时（跨项目恢复），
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
  /** 可恢复 agent 失败后的默认重试次数。 */
  defaultAgentRetries?: number;
}

export function createWorkflowTool(options: WorkflowToolOptions = {}): ToolDefinition<typeof workflowToolSchema, any> {
  const fallbackCwd = options.cwd ?? process.cwd();
  const fallbackStorage = options.storage ?? createWorkflowStorage(fallbackCwd);
  const defaults = resolveWorkflowToolDefaults(options, fallbackCwd);
  // 惰性构造：WorkflowManager 的构造器会扫描——并在陈旧运行恢复时
  // **重写**——cwd 的运行存储。只需要工具 schema/description 的调用方（上下文
  // 测量、release gate）绝不能顺带碰开发者的真实全局运行存储。
  let fallbackManager: WorkflowManager | undefined;
  const getManager = () => {
    const provided = options.getManager?.() ?? options.manager;
    if (provided) return provided;
    if (!fallbackManager) {
      fallbackManager = new WorkflowManager({
        // 绑定到工厂时的 cwd，而不是 execute 时重读 process.cwd()（r1 NIT：
        // 否则会与 fallbackStorage 脑裂）。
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
      "Execute layer: run a saved/builtin workflow by `name`, resume with `resumeFromRunId`, or (only when hasUI is explicitly false) start an inline `script`. With UI or omitted hasUI, inline script is rejected — author via /plan then approve (dispatch), or save then `name`. Subagents via agent()/parallel()/pipeline(). `/deep-research` is a separate slash.",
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
      // `name` 通过与内置斜杠命令和已保存 workflow 命令相同的注册表解析（见
      // workflow/patterns/builtin.ts / persistence/saved.ts）：冲突时该项目/用户已保存的同名
      // workflow 优先，否则使用精选的内置模式之一。这使模型可按名称调用精选模式，
      // 而无须从头编写等价脚本（对需要特定工具的模式，正确的执行上下文——如
      // deep-research 的 web 工具——也会一并携带）。
      let invocationTools: ToolDefinition[] | undefined;
      let invocationToolset: string | undefined;
      let script: string;
      if (params.name) {
        if (params.resumeFromRunId) {
          throw new Error(
            "workflow: `name` cannot be combined with `resumeFromRunId` — resume with an edited `script` instead.",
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

      // 迭代 / 缓存前缀复用：以编辑后的脚本恢复先前运行，而非创建全新运行。
      // 未改动的 agent() 调用从先前运行的日志重放，首个被编辑/新增的调用及其后的
      // 所有内容实时重跑。始终后台执行（被恢复的运行是分离的，结果回传到对话中）。
      if (params.resumeMode !== undefined && !params.resumeFromRunId) {
        throw new Error("workflow: `resumeMode` only applies together with `resumeFromRunId`.");
      }
      if (
        (params.forceLiveFromCallId !== undefined || params.forceLiveFromCheckpointId !== undefined) &&
        !params.resumeFromRunId
      ) {
        throw new Error(
          "workflow: `forceLiveFromCallId` / `forceLiveFromCheckpointId` only apply together with `resumeFromRunId`.",
        );
      }
      if (params.forceLiveFromCallId !== undefined && params.forceLiveFromCheckpointId !== undefined) {
        throw new Error(
          "workflow: pass only one of `forceLiveFromCallId` or `forceLiveFromCheckpointId`.",
        );
      }
      if (params.resumeFromRunId) {
        const runId = params.resumeFromRunId;
        // P1 scriptRev：有 UI 时用 ui.confirm；无 UI → assertScriptRevOrConfirm fail-closed。
        const uiConfirm =
          (ctx as CheckpointUiContext | undefined)?.hasUI && (ctx as CheckpointUiContext).ui?.confirm
            ? async (message: string) =>
                Boolean(await (ctx as CheckpointUiContext).ui!.confirm!("Script revision", message))
            : undefined;
        const forceLiveFrom =
          params.forceLiveFromCallId !== undefined
            ? { callId: params.forceLiveFromCallId }
            : params.forceLiveFromCheckpointId !== undefined
              ? { checkpointId: params.forceLiveFromCheckpointId }
              : undefined;
        const resumed = await manager.resume(runId, {
          script,
          args: params.args,
          // 仅显式提升——resume 保留启动时上限，除非调用方传入更高的
          // maxAgents（见 WorkflowManager.resume）。
          maxAgents: params.maxAgents,
          resumeMode: params.resumeMode,
          forceLiveFrom,
          confirm: uiConfirm,
        });
        if (!resumed) {
          throw new Error(resumeFailureText(manager, runId, params.maxAgents));
        }
        return withStructuredContent(
          {
            content: [{ type: "text", text: resumedText(parsed.meta.name, runId, manager.getRun(runId)?.resumeMode ?? params.resumeMode) }],
            details: { runId, background: true, resumedFrom: runId },
          },
          { runId, status: "resumed" },
        );
      }

      // M1：有 UI / hasUI 缺省 → 拒内联 script 直 start（fail-closed）。
      // `!resumeFromRunId` 是防御性冗余：resume 已在上方早退，闸若上移也不误伤 resume。
      // 已 resolve 的 name 亦不套本闸；仅显式 hasUI===false 可内联（测例/无头）。
      if (!params.name && !params.resumeFromRunId) {
        const uiFlag = (ctx as CheckpointUiContext | undefined)?.hasUI;
        if (uiFlag !== false) {
          throw new Error(
            [
              "内联 script 不能经 workflow tool 直接执行。",
              "请先 /plan 编写并批准，由 workflow 层单次分发；",
              "或 /workflows save 后按 name 走 saved 路径。",
            ].join("\n"),
          );
        }
      }

      // checkpoint() 仅在带 UI 的前台运行中征求人类答复，后台运行是分离的，因此
      // 无 UI 时走它的无头路径。kind → 对话框原语的映射见 ./ui-confirm.ts。
      const confirm = createCheckpointConfirm(ctx as CheckpointUiContext | undefined);

      // 模型传来的旋钮 + 本次解析出的工具集：一次投影，两个入口共用。两处各抄一份的话，
      // 加一个旋钮很容易只改一边（与 manager/persist.ts 的标量清单同一类缺陷）。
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

      // 同步执行（阻塞）——但经由管理器路由，使运行在运行期间实时出现在 /workflows
      // 导航器和任务面板中，并留存在历史里。我们仍阻塞等待结果并内联返回，
      // 因此模型在同一回合获得完整输出。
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

      let result: WorkflowRunResult;
      try {
        result = await manager.runSync(script, params.args, {
          ...knobOptions,
          confirm,
          externalSignal: signal,
          onProgress(live) {
            // 尾随沿合并：大量并发 agent 时进度事件每秒触发
            // 数百次，每次都全量 recompute+渲染会卡住宿主事件循环。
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
      } catch (error) {
        flushProgress();
        if (signal?.aborted || (error instanceof WorkflowError && error.code === WorkflowErrorCode.WORKFLOW_ABORTED)) {
          for (const agent of snapshot.agents) {
            if (agent.status === "running") {
              agent.status = "skipped";
              agent.error = "aborted";
            }
          }
          snapshot = recomputeWorkflowSnapshot(snapshot);
          display.complete(snapshot);
          throw new Error("Workflow was aborted");
        }
        throw error;
      }

      flushProgress(); // 任何出口都不得残留游移计时器，含此处的 throw
      if (result.agentCount === 0) {
        throw new Error(
          "workflow scripts must call agent() at least once; this workflow declared phases but did not run any subagents",
        );
      }

      flushProgress();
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
 * 继续，完成时对话自动恢复，因此用户只需在此等待（或去做别的事）。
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
 * 向模型说明：可用编辑后的脚本恢复已完成或进行中运行的迭代，而无须重跑整个
 * workflow 的单行提示。未改动的 agent() 调用从日志（缓存）重放，只有编辑/新增的
 * 才会重跑，无可引用的 runId 时省略。
 */
export function reviseHint(runId: string | undefined): string {
  if (!runId) return "";
  return `To revise without re-running everything: re-call workflow with resumeFromRunId="${runId}" and an edited script — unchanged agent() calls replay from cache, only edited/new ones re-run.`;
}

/**
 * 模型以编辑后的脚本恢复运行时返回的工具结果。被恢复的运行始终后台运行，
 * 其结果稍后回传。
 */
export function resumedText(
  name: string,
  runId: string,
  resumeMode?: "prefix" | "replay-completed",
): string {
  const mode = resumeMode === "replay-completed" ? "replay-completed" : "prefix";
  const replay =
    mode === "replay-completed"
      ? "Completed agent() calls in the same parallel() or pipeline() window also replay across a never-completed gap. A changed call, and anything dispatched after an await, still re-runs."
      : "Unchanged agent() calls replay from that run's journal (cache); the first edited or newly inserted agent() call — and everything after it — re-runs live.";
  return [
    `Workflow "${name}" resumed from run ${runId} with your edited script (resumeMode=${mode}).`,
    replay,
    "It runs in the background; the result is delivered back here when it finishes,",
    "and the conversation continues automatically. The user can wait or keep working.",
    `Track or cancel it with /workflows status ${runId} or /workflows stop ${runId}.`,
  ].join("\n");
}

/**
 * 解释为何无法恢复 resumeFromRunId 的运行，使模型得到清晰的工具错误而非静默失败。
 * 检查实时 + 持久化状态以指出具体原因（未找到 / 运行中 / 已完成 / 已停止）。
 */
export function resumeFailureText(manager: WorkflowManager, runId: string, requestedMaxAgents?: number): string {
  const active = manager.getRun(runId);
  if (active?.status === "running") {
    return `Cannot resume workflow run "${runId}": it is still running. Wait for it to finish (or /workflows stop ${runId}) before resuming with an edited script.`;
  }
  const persisted = manager.getPersistence().load(runId);
  if (!persisted) {
    return `Cannot resume workflow run "${runId}": no run with that ID was found. Use the runId from a prior workflow result. To start fresh, use /plan then approve (dispatch), or /workflows save then pass \`name\`.`;
  }
  if (persisted.status === "completed") {
    return `Cannot resume workflow run "${runId}": it already completed. To start fresh, use /plan then approve (dispatch), or /workflows save then pass \`name\`.`;
  }
  if (persisted.status === "aborted" || active?.status === "aborted") {
    return `Cannot resume workflow run "${runId}": it was stopped/aborted and is not resumable. To start fresh, use /plan then approve (dispatch), or /workflows save then pass \`name\`.`;
  }
  if (!persisted.script) {
    return `Cannot resume workflow run "${runId}": it has no persisted script to resume. To start fresh, use /plan then approve (dispatch), or /workflows save then pass \`name\`.`;
  }
  if (typeof requestedMaxAgents === "number" && Number.isFinite(requestedMaxAgents)) {
    const effectivePrior = persisted.maxAgents ?? MAX_AGENTS_PER_RUN;
    if (Math.floor(requestedMaxAgents) <= effectivePrior) {
      return `Cannot resume workflow run "${runId}": cannot lower or keep maxAgents at ${effectivePrior}; pass maxAgents > ${effectivePrior}.`;
    }
  }
  return `Cannot resume workflow run "${runId}": it is not currently resumable (it may be busy under another process). Try again shortly. To start fresh, use /plan then approve (dispatch), or /workflows save then pass \`name\`.`;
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
  if (typeof value.script !== "string") throw new Error("workflow requires either `script` or `name` to be a string");
  return { ...value, script: value.script.trim() } as WorkflowToolInput;
}
