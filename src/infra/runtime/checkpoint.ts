/**
 * 工作流检查点：跨层共享的数据形状。
 *
 * `workflow/value.ts` 负责生成与判定（`hashCheckpoint` / `isWorkflowCheckpointInput`），
 * `infra/persistence/run.ts` 把它写进运行记录；挂起错误 `WorkflowCheckpointSuspensionError`
 * 已在 `errors.ts`，因此类型同放 `infra/runtime`。
 */

export interface WorkflowCheckpointInput {
  readonly checkpointId: string;
  readonly kind: string;
  readonly payload: unknown;
}

export interface WorkflowCheckpoint extends WorkflowCheckpointInput {
  readonly version: 1;
  readonly status: "waiting" | "resuming" | "consumed";
  readonly response?: unknown;
  readonly createdAt: string;
  readonly consumedAt?: string;
  /** 创建时的 callSeq 下标；供 forceLiveFrom.checkpointId 历史锚点解析。 */
  readonly callIndex?: number;
  /** 创建时的帧 runId。 */
  readonly frameRunId?: string;
}

/* ── 生命周期词汇表 ────────────────────────────────────────────────────────
 * 下面这张表是读取侧状态词汇的**必填表**：给 union 加新状态而不在此表态，
 * `satisfies` 直接编译失败——新状态的语义必须由作者说出来，
 * 而不是等某个调用点的比较悄悄漏掉它。
 *
 * 生产者仍照原样写字面量（`status: "waiting"` 等）：这里分类的是**读取侧**的
 * 问法，不是构造。
 */

/** checkpoint 生命周期的全部状态。 */
export type WorkflowCheckpointStatus = WorkflowCheckpoint["status"];

/** 一个状态在当前时刻允许被怎样对待。 */
interface CheckpointCapabilities {
  /** 脚本还挂在 `checkpoint()` 上，等人给出回应。 */
  readonly awaitingResponse: boolean;
  /** 回应已经附上、但还没被重放消耗，可以被续跑消费掉。 */
  readonly resumingWithResponse: boolean;
  /** 回应已消耗，这个点上没有未了结的事。 */
  readonly settled: boolean;
}

const CHECKPOINT_CAPABILITIES = {
  waiting: { awaitingResponse: true, resumingWithResponse: false, settled: false },
  resuming: { awaitingResponse: false, resumingWithResponse: true, settled: false },
  consumed: { awaitingResponse: false, resumingWithResponse: false, settled: true },
} as const satisfies Record<WorkflowCheckpointStatus, CheckpointCapabilities>;

function capabilitiesOf(checkpoint: WorkflowCheckpoint): CheckpointCapabilities {
  return CHECKPOINT_CAPABILITIES[checkpoint.status];
}

/** 三个谓词都接受 `undefined`：**没有检查点就不处于任何一种状态**。 */

/** 正挂起等待回应（运行因此应显示为 paused / 需要用户答复）。 */
export function checkpointIsAwaitingResponse(checkpoint: WorkflowCheckpoint | undefined): boolean {
  return checkpoint !== undefined && capabilitiesOf(checkpoint).awaitingResponse;
}

/** 携带已附上的回应，等待被重放消耗。 */
export function checkpointIsResumingWithResponse(checkpoint: WorkflowCheckpoint | undefined): boolean {
  return checkpoint !== undefined && capabilitiesOf(checkpoint).resumingWithResponse;
}

/** 已结算（`consumed`）；未结算的点上仍有事要做。 */
export function checkpointIsSettled(checkpoint: WorkflowCheckpoint | undefined): boolean {
  return checkpoint !== undefined && capabilitiesOf(checkpoint).settled;
}

/**
 * 「按 id 回应 / 恢复某个检查点」的两级前置校验：**存在性**与 **id 一致性**，
 * 失败即抛。通过时返回收窄后的记录（调用点因此不需要 `!` 就能继续用 `persisted`
 * 的其他字段与它的 `checkpoint`）。
 *
 * 收敛的理由是文案：`attachCheckpointResponse()` 与 `resume()` 遇到同一种状况必须
 * 说出**逐字相同**的话，否则同一个失败在导航器与 `workflow_control` 里是两个故事，
 * 而这两处都没有测试锁住字符串。至于状态是否允许回应，两个调用点问的是不同问题
 * （一个要求“正等待”，一个要求“别还等着”），故留给各自判定。
 */
export function requireResumableCheckpoint<P extends { checkpoint?: WorkflowCheckpoint }>(
  persisted: P | undefined | null,
  checkpointId: string,
): P & { checkpoint: WorkflowCheckpoint } {
  const checkpoint = persisted?.checkpoint;
  if (!checkpoint) throw new Error("run has no durable checkpoint");
  if (checkpoint.checkpointId !== checkpointId) {
    throw new Error(
      `stale checkpoint response: expected ${JSON.stringify(checkpoint.checkpointId)}, received ${JSON.stringify(checkpointId)}`,
    );
  }
  return persisted as P & { checkpoint: WorkflowCheckpoint };
}
