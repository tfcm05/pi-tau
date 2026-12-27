/**
 * 工作流脚本中 `agent()` 调用点的入口：校验线程合法性并记账，然后把调用交给
 * `./agent-call/impl.ts` 的实现。
 *
 * 只有两件事属于这一个调用点：参数校验与同线程的串行约束。校验、预留、路由、worktree、
 * journal、runner 与收尾这条主干位于 `./agent-call/impl.ts`。
 *
 * 本模块不持有运行时状态：`runWorkflow` 的 20 项局部变量与参数经 `AgentCallerContext`
 * 注入，实现在自己首行解构成同名局部。
 *
 * 与 `quality.ts` 一样不依赖 `index.ts`；与 run.ts 之间只有 `import type`（编译期擦除），
 * 因此不存在运行时循环依赖。
 */
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { assertAgentCallOptions } from "../script/call-options.js";
import type { AgentOptions, SharedRuntime, WorkflowAgentRunner, WorkflowRunOptions } from "../types.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { WorkflowLogger } from "../infra/runtime/logger.js";
import type { ModelRoutingConfig } from "../infra/models/routing.js";
import type { SharedStore } from "../infra/runtime/shared-store.js";
import { createAgentImpl } from "./agent-call/impl.js";
// 仅类型导入（编译期擦除），避免与 run.ts 形成运行时循环依赖。
import type { RuntimeState } from "./run.js";

export interface AgentCallerContext {
  options: WorkflowRunOptions;
  /** 由元数据 model 与 phases 解析出的路由表。没有路由键时 routes 为空，但仍为对象。 */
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
  /** 阶段子预算表的快照上报。警告标志由 false 变为 true 后必须再 emit 一次，见 impl。 */
  emitPhaseBudgets: () => void;
  agentLimitError: (requiredSlots?: number, helper?: string) => WorkflowError;
  ensureAgentCapacity: (requiredSlots?: number, helper?: string) => void;
  cancellationSignal: () => AbortSignal;
  throwIfAborted: () => void;
}

/** 构造脚本可见的 `agent` 入口与其真实实现 `agentImpl`。 */
export function createAgentCaller(ctx: AgentCallerContext): {
  agent: (prompt: string, agentOptions: AgentOptions) => Promise<unknown>;
  agentImpl: (prompt: string, agentOptions: AgentOptions) => Promise<unknown>;
} {
  /**
   * 调用级的 `timeoutMs` 采用同步校验：在分配会话之前检查，而不是先创建会话再立即中止
   * 它。0、负数、NaN、Infinity 与溢出会让每次重试尝试都创建一个无用的 session，因此这里
   * 直接抛出 SCRIPT_VALIDATION_ERROR。
   *
   * 必须同步抛出，不能返回 rejected promise：脚本里的 fire-and-forget 调用
   * （`void agent(...)`）否则会把它变成未处理的 rejection。
   */
  // 线程串行与在途记账只碰 shared；其余 18 项由 impl 自己在首行解构。
  const { shared } = ctx;

  const agent = (prompt: string, agentOptions: AgentOptions = {}): Promise<unknown> => {
    assertAgentCallOptions(agentOptions);
    const rawThread = agentOptions.thread;
    const thread = rawThread === undefined ? undefined : typeof rawThread === "string" ? rawThread.trim() : "";
    let call: Promise<unknown>;
    if (rawThread !== undefined && !thread) {
      call = Promise.reject(
        new WorkflowError("agent() thread must be a non-empty string", WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, {
          retryable: false,
        }),
      );
    } else if (thread && shared.activeThreads.has(thread)) {
      call = Promise.reject(
        new WorkflowError(
          `agent thread "${thread}" is already running; same-thread calls must be sequential`,
          WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
          { retryable: false },
        ),
      );
    } else {
      if (thread) shared.activeThreads.add(thread);
      call = agentImpl(prompt, thread === rawThread ? agentOptions : { ...agentOptions, thread });
      if (thread) call = call.finally(() => shared.activeThreads.delete(thread));
    }
    // 跟踪每个调用，无论脚本是否等待它，使顶层运行能在结束前收尾尚未完成的调用（见
    // SharedRuntime.inFlight 以及实现体 finally 中的收尾）。这样即使脚本漏写了 `await`，agent
    // 也不会在运行销毁之后继续变更状态。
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
