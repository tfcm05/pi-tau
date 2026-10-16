/**
 * `workflow/agent-call.ts` — 工作流脚本里 `agent()` 这一个调用点的入口：
 * 线程合法性校验与簿记，然后把调用交给 `./agent-call/impl.ts` 的实现体。
 *
 * 入口只做两件真正属于「调用点」的事：参数校验、同线程串行约束；
 * 校验→预留→路由→worktree→journal→runner→收尾的主干在 `./agent-call/impl.ts`。
 *
 * 运行时状态一律不自己持有：`runWorkflow` 的 20 项局部/参数经 `AgentCallerContext`
 * 注入，实现在自己首行解构成同名局部。
 *
 * 与 `quality.ts` 一样不依赖 `index.ts`；与 run.ts 只有类型层面的
 * `import type`（编译期擦除），故无运行时循环依赖。
 */
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { MAX_TIMEOUT_MS } from "../infra/runtime/config.js";
import type { AgentOptions, SharedRuntime, WorkflowAgentRunner, WorkflowRunOptions } from "./types.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { WorkflowLogger } from "../infra/runtime/logger.js";
import type { ModelRoutingConfig } from "../infra/models/routing.js";
import type { SharedStore } from "../infra/runtime/shared-store.js";
import { createAgentImpl } from "./agent-call/impl.js";
// 仅类型导入（编译期擦除），避免与 run.ts 形成运行时循环依赖。
import type { RuntimeState } from "./run.js";

export interface AgentCallerContext {
  options: WorkflowRunOptions;
  /** 元数据 model/phases 解析出的路由表（无路由键时 routes 为空，永不为 null）。 */
  routingConfig: ModelRoutingConfig;
  maxAgents: number;
  /** null 表示不设 agent 超时（options.agentTimeoutMs 可为 null）。 */
  agentTimeoutMs: number | null;
  runId: string;
  baseCwd: string;
  agentRegistry: AgentRegistry;
  logger: WorkflowLogger;
  state: RuntimeState;
  agentRunner: WorkflowAgentRunner;
  shared: SharedRuntime;
  limiter: SharedRuntime["limiter"];
  store: SharedStore;
  log: (message: string) => void;
  phase: (title: string, phaseOptions?: { budget?: number }) => void;
  budget: {
    readonly total: number | null;
    readonly spent: () => number;
    readonly remaining: () => number;
    readonly costTotal: number | null;
    readonly spentCost: () => number;
    readonly remainingCost: () => number;
  };
  /** 阶段子预算表快照上报（80% 警告翻 warned 后必须再 emit 一次，见 impl）。 */
  emitPhaseBudgets: () => void;
  agentLimitError: (requiredSlots?: number, helper?: string) => WorkflowError;
  ensureAgentCapacity: (requiredSlots?: number, helper?: string) => void;
  isAborted: () => boolean;
  throwIfAborted: () => void;
}

/** 构造脚本可见的 `agent` 入口与其真实实现 `agentImpl`。 */
export function createAgentCaller(ctx: AgentCallerContext): {
  agent: (prompt: string, agentOptions: AgentOptions) => Promise<unknown>;
  agentImpl: (prompt: string, agentOptions: AgentOptions) => Promise<unknown>;
} {
  const {
    options, routingConfig, maxAgents, agentTimeoutMs, runId, baseCwd, agentRegistry,
    logger, state, agentRunner, shared, limiter, store, log, phase, budget,
    agentLimitError, ensureAgentCapacity, isAborted, throwIfAborted,
  } = ctx;

  /**
   * 调用级的 `timeoutMs` 是**同步**校验的：它会在分配会话之前检查，而不是
   * 生成一个会话再立即把它中止。0/负数/NaN/Infinity/溢出会让每次重试尝试都
   * 白烧一个 session，所以这里直接抛 SCRIPT_VALIDATION_ERROR。
   *
   * 必须同步抛（而不是返回 rejected promise）：脚本里一句 fire-and-forget 的
   * `void agent(...)` 不能把这种错误暴露成未处理的 rejection。
   */
  const assertValidCallTimeout = (timeoutMs: number | null | undefined): void => {
    if (timeoutMs === undefined || timeoutMs === null) return;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new WorkflowError(
        `agent() timeoutMs must be a finite number of milliseconds in [1, ${MAX_TIMEOUT_MS}]`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
  };
  const agent = (prompt: string, agentOptions: AgentOptions = {}): Promise<unknown> => {
    assertValidCallTimeout(agentOptions.timeoutMs);
    const rawThread = agentOptions.thread;
    const thread = rawThread === undefined ? undefined : typeof rawThread === "string" ? rawThread.trim() : "";
    let call: Promise<unknown>;
    if (rawThread !== undefined && !thread) {
      call = Promise.reject(
        new WorkflowError("agent() thread must be a non-empty string", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
          recoverable: false,
        }),
      );
    } else if (thread && shared.activeThreads.has(thread)) {
      call = Promise.reject(
        new WorkflowError(
          `agent thread "${thread}" is already running; same-thread calls must be sequential`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { recoverable: false },
        ),
      );
    } else {
      if (thread) shared.activeThreads.add(thread);
      call = agentImpl(prompt, thread === rawThread ? agentOptions : { ...agentOptions, thread });
      if (thread) call = call.finally(() => shared.activeThreads.delete(thread));
    }
    // 跟踪每个调用（无论是否等待），让顶层运行能在完成前排空未完成的
    // 调用（见 SharedRuntime.inFlight 与实现体 finally 中的排空）——这正是阻止
    // 被遗忘的 `await` 让 agent 在运行销毁后继续变更状态的东西。
    shared.inFlight.add(call);
    // 在此附加处理器（独立于脚本自己对返回 promise 做什么）也意味着
    // 未等待调用的最终拒绝永远不会成为使进程崩溃的未处理拒绝。
    call.catch(() => {}).finally(() => shared.inFlight.delete(call));
    return call;
  };

  // 实现体在 `./agent-call/impl.ts`，依赖经同一个 ctx 原样转交。
  const agentImpl = createAgentImpl(ctx);

  return { agent, agentImpl };
}
