/**
 * `WorkflowManager` 的事件词汇表，也是唯一来源：名字、载荷、订阅分组都从这里出。
 *
 * 如果签名写成 `emitLive(event: string, payload: unknown)` 这种形式，编译器就无法检查漏发与
 * 拼错，发出没有订阅者的事件同样能通过检查。这里从三个方面收紧约束：
 *
 *   - 名字：`WORKFLOW_EVENT_NAMES` 是受 `satisfies` 约束的数组字面量，订阅分组由它过滤得出。
 *     新增事件却忘了归类时会编译失败。
 *   - **载荷**：`WorkflowEventPayload` 按名字给出形状，配合文件末尾对
 *     `WorkflowManager` 的声明合并，`emit`/`on`/`off` 全按键收窄：发错名字、
 *     发错载荷、取错字段，都是编译错误。
 *   - **分组**：`PANEL_RENDER_EVENTS` / `RUN_END_EVENTS` / `PROGRESS_EVENTS` /
 *     `FINAL_EVENTS`。需要「全部事件」时直接用 {@link WORKFLOW_EVENT_NAMES}。
 *
 * 放在 `workflow/` 而不是 `infra/` 或 `manager/`：载荷用到 `WorkflowRunResult`，
 * 而 `infra/` 对 `workflow/` 零引用，放进去会让分层箭头掉头。`manager/`、`ui/`、
 * `commands/` 本来就依赖 `workflow/`，取这里零代价。
 */

import type { AgentHistoryEntry } from "./infra/runtime/agent-history.js";
import type { AgentUsage, RunTokenUsage } from "./infra/runtime/agent-usage.js";
import type { WorkflowErrorCode } from "./infra/runtime/errors.js";
import type { WorkflowRunResult } from "./types.js";

/** 所有事件都带运行 id——监听器据此过滤掉与自己无关的运行。 */
interface RunScoped {
  runId: string;
}

/**
 * 错误载荷的最小形状。`WorkflowError`（带 `resetHint`）与宿主错误天然兼容，
 * 订阅方按需收窄即可；这里不假装知道更多。
 */
export interface WorkflowErrorLike {
  message?: string;
  code?: WorkflowErrorCode;
  resetHint?: string;
}

/**
 * 事件名到载荷的映射。修改这里即修改契约，发出端与订阅端会同时受约束。
 *
 * 载荷形状沿用发出端既有写法（`{ runId, ...回调事件 }`），`unknown` 只出现在确有其事
 * 的位置（agent 结果、错误对象）。
 */
export interface WorkflowEventPayload {
  /** 新运行被接受（含恢复出的后台运行）。 */
  started: RunScoped;
  /** 运行失败。 */
  error: RunScoped & { error?: WorkflowErrorLike };
  /** 运行成功结束，带顶层 `runWorkflow` 结果。 */
  complete: RunScoped & { result: WorkflowRunResult };
  /** 运行被 stop() 终止。 */
  stopped: RunScoped;
  /**
   * 运行被删除（`deleteRun()`）：记录与内存条目都没了。
   *
   * 这是一个**终结**事件：删除之后不可能再有任何后续事件，所以订阅者必须把它
   * 当成收尾信号——否则监听器与状态行会永远留在那里（见 FINAL_EVENT_NAMES）。
   */
  deleted: RunScoped;
  /**
   * 运行提交为 `detached`：`usage_limit` 等配额、`recovery_confirmation` 等需要明确确认，
   * 或用户 `detach`（无 reason；重建仍需等旧执行体结算）。不是本地 Agent 停车。
   */
  detached: RunScoped & {
    reason?: string;
    executionSeq?: number;
    recoveryCallId?: string;
    error?: WorkflowErrorLike;
    resetHint?: string;
  };
  /** 运行重新获得执行体（reattach）。 */
  reattached: RunScoped;
  /** 运行内的一条日志（含恢复期告警）。 */
  log: RunScoped & { message: string };
  /** 进入某个阶段（脚本的 `phase()`）。 */
  phase: RunScoped & { title: string };
  /**
   * 子代理开始。`id` 是本次调用的运行时身份（`${runId}:${callIndex}`），
   * `replayed` 表示来自日志重放而非新子进程。
   */
  agentStart: RunScoped & {
    id: string;
    label: string;
    phase?: string;
    prompt: string;
    model?: string;
    replayed?: boolean;
  };
  /** 子代理模型解析完成（早于 `agentEnd`，用于更正档位路由后的显示）。 */
  agentModel: RunScoped & {
    /** 快照条目的数字 id（`agentsById` 的键），供详情视图定位。 */
    agentId?: number;
    id: string;
    label: string;
    phase?: string;
    model: string;
  };
  /** 子代理结束。 */
  agentEnd: RunScoped & {
    id: string;
    label: string;
    phase?: string;
    result: unknown;
    tokens?: number;
    tokenUsage?: AgentUsage;
    model?: string;
    error?: string;
    errorCode?: WorkflowErrorCode;
    retryable?: boolean;
    origin?: string;
  };
  /** 子代理的对话历史增长（详情视图据此增量渲染）。 */
  agentHistory: RunScoped & {
    agentId?: number;
    id: string;
    label: string;
    phase?: string;
    history: AgentHistoryEntry[];
  };
  /**
   * 运行级 token 用量更新——实时 token/s 计数器与各面板据此刷新。
   * `usage` 可能缺席：发出端直接透传 `managed.snapshot.tokenUsage`，而它要到
   * 第一次提交用量之后才有值。
   */
  tokenUsage: RunScoped & { usage?: RunTokenUsage };
}

/** 事件名联合。 */
export type WorkflowEventName = keyof WorkflowEventPayload;

/** 事件名到已注入 runId 的载荷的映射。`emit`、`on` 与 `off` 的键都取自这里。 */
export type WorkflowEvent = { [K in WorkflowEventName]: WorkflowEventPayload[K] };

/**
 * 全部事件名，运行时可见。顺序为生命周期、运行级进度、代理级进度。
 * 数组字面量受 `satisfies` 约束，因此漏写或写错任何一个都会编译失败。
 */
export const WORKFLOW_EVENT_NAMES = [
  "started",
  "detached",
  "reattached",
  "stopped",
  "deleted",
  "complete",
  "error",
  "log",
  "phase",
  "tokenUsage",
  "agentStart",
  "agentModel",
  "agentEnd",
  "agentHistory",
] as const satisfies readonly WorkflowEventName[];

/** 运行终结之后不会再有事发生的事件。 */
const FINAL_EVENT_NAMES = ["complete", "error", "stopped", "deleted"] as const satisfies readonly WorkflowEventName[];

/** 终结事件：任务面板据此丢弃该运行的 token 速率样本。 */
export const RUN_END_EVENTS: readonly WorkflowEventName[] = FINAL_EVENT_NAMES;

/**
 * 任务面板（`ui/panel.ts`）需要重绘的事件：**除 `agentHistory` 之外的全部**。
 *
 * 两点是行为约定，不是随手挑的清单：
 *   - 必须**包含**终结事件——面板要把跑完的运行重绘成完成态、并从活动列表里移走；
 *     只订阅“非终结”会让结束的运行一直显示为运行中。
 *   - 必须**排除** `agentHistory`——它每个并行 agent 每秒可更新数次，只有详情视图
 *     会消费，面板跟着重绘
 *     纯属浪费。
 * `tokenUsage` 在其中是为了让详细面板的 token/s 计数器随用量累积刷新（而不只是在
 * 代理开始/结束时）；紧凑模式下多收几个事件无害——重绘相同内容。
 */
export const PANEL_RENDER_EVENTS: readonly WorkflowEventName[] = WORKFLOW_EVENT_NAMES.filter(
  (name) => name !== "agentHistory",
);

/** `/workflows` 状态行关心的高频进度事件（不含终结与代理明细）。 */
export const PROGRESS_EVENTS = ["agentStart", "agentEnd", "phase", "log", "tokenUsage"] as const satisfies
  readonly WorkflowEventName[];

/** 让 `/workflows` 收尾的状态事件。 */
export const FINAL_EVENTS = ["complete", "error", "stopped", "detached", "deleted"] as const satisfies readonly WorkflowEventName[];

/**
 * 把 `WorkflowManager` 的事件通道收进类型系统——**模块增强**，运行时一行不动。
 *
 * `WorkflowManager extends EventEmitter` 的 emit/on/off 在基类里都是 `(event: string,
 * ...args: any[])`，于是订阅端与发出端都无人看守。这里按键给它加重载：事件名必须是
 * 词汇表里的名字、载荷必须是对应的形状，`this.emit("complete", { runId })` 少写字段
 * 就是编译错误。重载收窄的是 `WorkflowManager` 实例的静态类型，不影响其它 EventEmitter。
 *
 * 用 `declare module` 而不是在本文件声明同名接口：后者会与 import 冲突（同一个名字
 * 不能既是从别处导入的类型、又是本地声明）。循环引用只在类型层（events → manager →
 * events），编译期解析，运行时无环。
 */
declare module "./manager/manager.js" {
  interface WorkflowManager {
    emit<K extends WorkflowEventName>(event: K, payload: WorkflowEvent[K]): boolean;
    on<K extends WorkflowEventName>(event: K, listener: (payload: WorkflowEvent[K]) => void): this;
    off<K extends WorkflowEventName>(event: K, listener: (payload: WorkflowEvent[K]) => void): this;
  }
}
