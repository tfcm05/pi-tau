/**
 * `workflow/scopes.ts` — 执行器跨文件共享的 AsyncLocalStorage 作用域。
 *
 * 必须是**模块级单例**：`fanoutScope` 同时被 `agent-call.ts`（排队中的 agent
 * 在自己的扇出越界时退出）与 `run.ts` 的 parallel()/pipeline()（建立扇出作用域、
 * 中止整个扇出）使用，两边必须拿到同一个实例，扇出级取消才能跨模块生效。
 */
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 单个 parallel()/pipeline() 扇出的取消。某扇出的 agent() 调用预留超过
 * maxAgents 时越界调用抛出、整个扇出拒绝，但已预留并在限流器后排队等待的
 * agent 否则仍会排空。parallel()/pipeline() 每次调用经 fanoutScope.run()
 * 建立新作用域，agent() 在挂起于限流器之前同步捕获最近的外层作用域，
 * 仍在排队的 agent 能在自己的扇出越界时退出，不影响并发兄弟扇出或本扇出
 * 嵌套于其中的外层扇出（每层经 ALS 作用域获得自己的存储）。
 *
 * 取消限定于越界的扇出而非运行全局，是刻意的权衡（废除早期运行全局标志
 * 是因为它会误取消无辜的、独立捕获的兄弟批次）。后果：某扇出越界时，另一
 * 无关的、配额内的兄弟或嵌套内层扇出若仍在进行中，不会被取消，并完成已预留
 * 的 agent（总数仍以 maxAgents 为上限）。只有越界扇出自己的队列被短路。
 */
export interface FanoutBatch {
  cancelled: boolean;
  /** 同步分发窗口。thunk 的同步前缀结束后关掉，await 之后的调用不算同一批。 */
  dispatchOpen: boolean;
  /** 打开这个窗口的帧 runId。嵌套帧继承 ALS，但不继承这个标记。 */
  frame: string;
}

export const fanoutScope = new AsyncLocalStorage<FanoutBatch>();
/** 当前嵌套深度；用于限制 workflow() 递归。 */
export const workflowNestingScope = new AsyncLocalStorage<number>();
