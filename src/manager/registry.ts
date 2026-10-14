/**
 * `manager/registry.ts` — 运行的**内存登记**：条目本身、当前性判定、终止驱逐
 * 队列、以及各运行的执行 promise。`runs` Map 的拥有者与变更者只有这里，
 * manager 侧只保留编排与生命周期命令。
 *
 * 刻意不做任何 I/O：磁盘写入、租约、会话归属归 `WorkflowManager`——它的
 * `persistence` 字段会在构造后重建，登记处不该持有会变的依赖。
 */
import type { WorkflowRunResult } from "../workflow/index.js";
import { DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY, IN_MEMORY_TERMINAL_STATUSES } from "./persist.js";
import type { ManagedRun } from "./types.js";

export class RunRegistry {
  /**
   * `runs` 的生命周期约定：
   *
   *  - 运行启动（startInBackground/runSync）或恢复（resume()）时添加条目，
   *    总带活动 AbortController 和（通常）活动 RunLease。
   *  - "running"/"paused" 条目绝不驱逐——执行仍可能结束（挂起的
   *    executeRun() promise）或处于用量限制检查点/手动暂停中，调用方仍视其为
   *    “当前状态”。驱逐只在 executeRun() 将其完全确定为
   *    "completed" | "failed" | "aborted"（见 IN_MEMORY_TERMINAL_STATUSES）
   *    并持久化 + 释放租约后才考虑，即严格晚于 executeRun() 成功/捕获尾部
   *    中同样 isCurrent() 门控的 persistRun()/releaseRunLease() 调用。
   *  - 终端条目可驱逐（markTerminal()）但不一定立即：最多保留
   *    maxTerminalRunsInMemory 个，最老优先，让完成后立即的 `getRun()` 调用
   *    （如 "complete" 事件自身的同步监听器——task-panel 结果投递、/workflows
   *    watch）仍能拿到内存中的对象。被驱逐即从 `runs` 移除，不再有人读写它。
   *  - getRun()/getSnapshot() 调用方必须把 "undefined"/null 视为“无实时内存
   *    副本”并回退到 listRuns()（内存副本消失后，persistence/run.ts 支撑的
   *    磁盘数据就是事实权威）——与对本进程从未在内存中有过的运行（例如别的
   *    进程启动、只经 listRuns() 见过）的处理一致。resume() 也绝不依赖 `runs`：
   *    总是从持久化重新加载，被驱逐的 runId 恢复起来与来自先前进程的完全一样。
   *  - isCurrent(managed) 与驱逐的组合方式和其与 resume()/deleteRun() 的相同：
   *    驱逐直接移除 map 条目，陈旧执行的后续结束（isCurrent() 检查）会
   *    看到 `this.runs.get(runId) !== managed`（实际是 undefined）并正确空操作，
   *    与 resume()/deleteRun() 之后完全相同。
   */
  private readonly runs = new Map<string, ManagedRun>();
  /**
   * 达到 IN_MEMORY_TERMINAL_STATUSES 的 runId 的 FIFO 队列，最老在前——
   * `runs` 的驱逐顺序（见其文档注释）。同一 runId 可出现多次（被驱逐后又
   * 恢复再终止），驱逐幂等（markTerminal() 删除前重新验证当前条目），
   * 重复无害。
   */
  private terminalRunQueue: string[] = [];
  private readonly maxTerminalRunsInMemory: number;

  /** 各受管运行的执行，pause/resume 可等待其结算，避免重叠。 */
  private readonly executions = new WeakMap<ManagedRun, Promise<WorkflowRunResult>>();

  constructor(maxTerminalRunsInMemory: number = DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY) {
    this.maxTerminalRunsInMemory = maxTerminalRunsInMemory;
  }

  /** 登记条目（启动/恢复时）。 */
  set(runId: string, managed: ManagedRun): void {
    this.runs.set(runId, managed);
  }

  get(runId: string): ManagedRun | undefined {
    return this.runs.get(runId);
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  delete(runId: string): boolean {
    return this.runs.delete(runId);
  }

  /** 内存中现存的全部条目（含暂停但未驱逐的），迭代顺序 = 插入顺序。 */
  values(): IterableIterator<ManagedRun> {
    return this.runs.values();
  }

  /**
   * `managed` 是否仍是其 runId 的当前条目。被取代的执行（resume()/
   * deleteRun() 之后仍在跑的旧执行，可能很久才结束）不得替较新的执行
   * 写盘或触碰租约状态，也不得向监听器发事件——见 WorkflowManager 的
   * writeRunToDisk()、emitLive() 和 executeRun() 的 await 后持久化调用。
   */
  isCurrent(managed: ManagedRun): boolean {
    return this.runs.get(managed.runId) === managed;
  }

  /**
   * 把 `runId` 标记为可驱逐（其执行已真正结束为终端状态，见
   * IN_MEMORY_TERMINAL_STATUSES），并驱逐超过 maxTerminalRunsInMemory 的
   * 最老合格条目。须在 executeRun() 同一 isCurrent() 门控的
   * persistRun()/releaseRunLease() 序列之后调用（完整约定见 `runs` 字段
   * 文档）——本方法删除前会重新验证当前条目状态，绝不会驱逐一个并非（或
   * 不再是）真正终端的运行，包括排队后、被轮到前又恢复回 "running" 的。
   */
  markTerminal(runId: string): void {
    this.terminalRunQueue.push(runId);
    while (this.terminalRunQueue.length > this.maxTerminalRunsInMemory) {
      const oldest = this.terminalRunQueue.shift();
      if (oldest === undefined) break;
      const current = this.runs.get(oldest);
      // 重新检查此 id 的当前条目（而非排队时处于终端的 ManagedRun 对象）——
      // resume() 可能已用全新、活动的执行替换它，那绝不能在这里被驱逐。
      if (current && IN_MEMORY_TERMINAL_STATUSES.has(current.status)) {
        this.runs.delete(oldest);
      }
    }
  }

  setExecution(managed: ManagedRun, promise: Promise<WorkflowRunResult>): void {
    this.executions.set(managed, promise);
  }

  getExecution(managed: ManagedRun): Promise<WorkflowRunResult> | undefined {
    return this.executions.get(managed);
  }
}
