/**
 * 宿主 ↔ 沙箱 worker 的同步 RPC 通道协议（budget.spent/remaining/spentCost/remainingCost）。
 *
 * 通道两端各写一半：worker 侧发起请求并等待，宿主侧同步应答。字段布局与
 * 编解码若两侧各写一份，一旦改动就会静默漂移（值能过、语义变了），故集中
 * 在本文件单源，两端只引用常量与函数。
 */

/** 通道总字节数。宿主按此分配 SharedArrayBuffer，worker 直接使用。 */
export const SYNC_CHANNEL_BYTES = 4096;

/**
 * 共享内存布局：i32 视图的 [0]=seq、[1]=state、[2]=payload 长度；
 * payload JSON 自本偏移起（保持 8 字节对齐，便于以后扩展头部字段）。
 */
export const SYNC_PAYLOAD_OFFSET = 16;

export const SYNC_STATE_IDLE = 0;
export const SYNC_STATE_REQUEST = 1;
export const SYNC_STATE_RESPONSE = 2;

/** 头部的 i32 视图（seq/state/len）。 */
export function syncHeader(buffer: SharedArrayBuffer): Int32Array {
  return new Int32Array(buffer, 0, SYNC_PAYLOAD_OFFSET / 4);
}

/** payload 的字节视图。 */
export function syncPayload(buffer: SharedArrayBuffer): Uint8Array {
  return new Uint8Array(buffer, SYNC_PAYLOAD_OFFSET);
}

/**
 * 非有限值的线格哨兵。
 *
 * `JSON.stringify(Infinity)` 得到 `"null"`——语义在这一步就丢了，脚本侧
 * 只能保底成 0。而「无预算上限」必须以 Infinity 呈现：`remaining()` 是预算
 * 软性限制的读取口，被误读成 0 等于宣称预算耗尽。故非有限值显式编码为本
 * 字符串，解码时还原。
 */
export const SYNC_INFINITY_TOKEN = "infinity";

/** 把预算读数编码为通道 payload（非有限值走显式哨兵）。 */
export function encodeSyncValue(value: number): string {
  return JSON.stringify(Number.isFinite(value) ? value : SYNC_INFINITY_TOKEN);
}

/**
 * 把通道 payload 解码为预算读数。
 * 空串、非法 JSON、非数值一律按 0——与「预算读取绝不抛错」的约定一致，
 * 且此时本该是宿主超时未应答的路径。
 */
export function decodeSyncValue(json: string): number {
  if (json === "") return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return 0;
  }
  if (parsed === SYNC_INFINITY_TOKEN) return Number.POSITIVE_INFINITY;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : 0;
}

/**
 * 预算同步 RPC 的四个函数名。
 *
 * 宿主的 `script()` 沙箱里 `budget.spent/remaining/spentCost/remainingCost` 跨线程同步取数，
 * 名字要同时出现在宿主派发、worker 发起、以及双方的校验里——只在这里写一次。
 */
export const BUDGET_SYNC_FNS = ["spent", "remaining", "spentCost", "remainingCost"] as const;

export type BudgetSyncFn = (typeof BUDGET_SYNC_FNS)[number];
