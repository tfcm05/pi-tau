/**
 * 运行的内存登记：条目本身、当前性判定、已结算快照的驱逐队列，以及各次执行的 promise。
 *
 * `runs` Map 只由本模块拥有和修改，manager 侧只保留编排与生命周期命令。
 *
 * 本模块不做任何 I/O：磁盘写入、租约与会话归属由 `WorkflowManager` 负责。它的
 * `persistence` 字段会在构造之后重建，登记处不应持有会变化的依赖。
 */
import type { WorkflowRunResult } from "../index.js";
import { DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY, IN_MEMORY_TERMINAL_STATUSES } from "./persist.js";
import type { ManagedRun } from "./types.js";

export class RunRegistry {
  /**
   * `runs` 的生命周期约定：
   *
   *  - `startInBackground`/`runSync`/`reattachRun()` 启动时放入条目，带活动的
   *    AbortController 和（通常）活动的 RunLease。
   *  - 活动、原地暂停或尚未完成资源结算的执行绝不驱逐。
   *  - 持久化并释放租约后，已完成、失败、已中止和已脱离的快照才可由 `markSettled()`
   *    标记。终态与脱离快照各自受 `maxTerminalRunsInMemory` 限制，最老的先淘汰。同步监听器在
   *    收尾事件中仍可从 `getRun()` 取得内存对象；脱离记录在磁盘上仍可恢复。
   *  - 调用方必须把 `undefined` 当成「内存里没有副本」，回退到 `listRuns()`
   *    读磁盘——磁盘是权威，与「本进程从未持有过这个运行」的处理一致。
   *    `reattachRun()` 不依赖已结算的快照：从持久化重新加载，被驱逐的 runId
   *    reattach 起来与来自别的进程时没有区别。
   *  - 驱逐直接删 map 条目，于是陈旧执行的 `isCurrent()` 会看到
   *    `this.runs.get(runId) !== managed`（实为 undefined）而正确空操作，
   *    效果与重建或删除运行相同。
   */
  private readonly runs = new Map<string, ManagedRun>();
  /** 已结算条目的 FIFO。替换或删除条目时取消旧执行的驱逐位置。 */
  private readonly settledRunIds = { terminal: new Set<string>(), detached: new Set<string>() };
  private readonly maxTerminalRunsInMemory: number;

  /** 各受管运行的执行 promise。重建前可以等待旧执行结算，避免重叠执行。 */
  private readonly executions = new WeakMap<ManagedRun, Promise<WorkflowRunResult>>();

  constructor(maxTerminalRunsInMemory: number = DEFAULT_MAX_TERMINAL_RUNS_IN_MEMORY) {
    this.maxTerminalRunsInMemory = maxTerminalRunsInMemory;
  }

  /** 登记条目，在启动或 reattach 时调用。 */
  set(runId: string, managed: ManagedRun): void {
    this.forgetSettlement(runId);
    this.runs.set(runId, managed);
  }

  get(runId: string): ManagedRun | undefined {
    return this.runs.get(runId);
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  delete(runId: string): boolean {
    this.forgetSettlement(runId);
    return this.runs.delete(runId);
  }

  /** 内存中现存的全部条目，包括已暂停但尚未驱逐的，迭代顺序为插入顺序。 */
  values(): IterableIterator<ManagedRun> {
    return this.runs.values();
  }

  /**
   * `managed` 是否仍是其 runId 的当前条目。被取代的执行——即 resume() 或 deleteRun()
   * 之后仍在运行的旧执行，可能很久之后才结束——不得替较新的执行写盘、改动租约状态，
   * 也不得向监听器发送事件。相关调用点见 WorkflowManager 的 writeRunToDisk()、
   * emitLive()，以及 executeRun() 中 await 之后的持久化调用。
   */
  isCurrent(managed: ManagedRun): boolean {
    return this.runs.get(managed.runId) === managed;
  }

  private forgetSettlement(runId: string): void {
    this.settledRunIds.terminal.delete(runId);
    this.settledRunIds.detached.delete(runId);
  }

  /** 仅在当前执行持久化、释放租约后标记；不改变磁盘上的运行状态。 */
  markSettled(runId: string): void {
    const bucketOf = (run: ManagedRun | undefined) => {
      if (!run || run.lease || run.settlementBlocked) return undefined;
      if (run.status === "detached") return "detached";
      if (IN_MEMORY_TERMINAL_STATUSES.has(run.status)) return "terminal";
      return undefined;
    };
    const bucket = bucketOf(this.runs.get(runId));
    if (!bucket) return;
    this.settledRunIds[bucket === "detached" ? "terminal" : "detached"].delete(runId);
    const queue = this.settledRunIds[bucket];
    queue.add(runId);
    while (queue.size > this.maxTerminalRunsInMemory) {
      const oldest = queue.values().next().value;
      if (oldest === undefined) break;
      queue.delete(oldest);
      if (bucketOf(this.runs.get(oldest)) === bucket) this.runs.delete(oldest);
    }
  }

  setExecution(managed: ManagedRun, promise: Promise<WorkflowRunResult>): void {
    this.executions.set(managed, promise);
  }

  getExecution(managed: ManagedRun): Promise<WorkflowRunResult> | undefined {
    return this.executions.get(managed);
  }
}
