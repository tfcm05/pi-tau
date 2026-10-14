/**
 * 限定在单个工作流运行范围内的内存键值存储。
 *
 * 每次运行开始时创建一个 `SharedStore` 实例，结束时销毁。两个 MCP 兼容的
 * 工具定义（`store_put` / `store_get`）注入每个 agent 的工具列表，让并行
 * agent 无需经脚本协调即可共享中间状态。
 *
 * Journal 集成：调用方把每个 agent 结果连同 `store.commitDelta(deltaKey)`
 * 捕获进 journal。恢复时 `store.applyDelta(delta)` 按 callSeq 顺序逐键合并重建
 * 存储状态，正确重放并行 agent 的写入，避免整体 Map restore() 的
 * “最后完成者胜出”顺序错误。已知局限：两个**并行** agent 写同一个键时，实时
 * 解析按最后**写入**顺序，而重放按 callSeq 顺序，于是最终值在实时与恢复之间
 * 可能不同（增量本身被忠实记录并重放，只有同键的先后不可重建）。
 *
 * 隔离：写入与读出都做深拷贝，调用方无法通过活引用改动存储状态。写入侧对
 * 每个键维护一份**事件日志**（见下），日志条目与可见值共享同一份克隆——回滚
 * 依赖这个共享关系，而调用方拿到的永远是另外的克隆。
 *
 * `deltaKey` 须在共享此存储的每个运行间唯一，而非仅在单个运行 callSeq 内：
 * 嵌套 `workflow()` 继承父级存储但从 0 重新开始自己的 callSeq，裸 callIndex
 * 会在父级 agent 与并发嵌套 agent（同样拿到索引 0）之间冲突——后提交者
 * 覆盖对方在 `agentDeltas` 中的条目。调用方把 `deltaKey` 组合为
 * `${runId}:${callIndex}`，由于每次运行（含每个嵌套运行）都有独立 `runId`，
 * 组合键在整个存储生命周期内唯一。
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** 存储条数上限——防失控工作流无限写入拖垮内存。 */
export const MAX_STORE_KEYS = 10_000;

/** 单值 JSON 序列化大小上限（字节）——防单条巨值挤爆快照与 journal。 */
export const MAX_STORE_VALUE_BYTES = 1_000_000;

/** 一个键上的一次写入：带窗口标签的是可回滚的尝试写入，无标签的是永久写入。 */
interface StoreWrite {
  /** 产生这次写入的 delta 窗口；`undefined` 表示不可被任何回滚移除。 */
  window?: string;
  value: unknown;
}

export class SharedStore {
  private readonly map = new Map<string, unknown>();
  // 增量 journal 的每 agent 写入增量，按运行唯一的 `${runId}:${callIndex}`
  // 键（见类文档），让共享此存储的嵌套 workflow() 不在裸 callIndex 上冲突。
  private readonly agentDeltas = new Map<string, Record<string, unknown>>();
  // 每键写入历史，为 `discardDelta` 实现**事件日志撤销**语义：每次被跟踪的
  // 写入压入一条带窗口标签的条目；`put()` / `applyDelta()` 这类未跟踪写入压入
  // 不带标签的条目，任何回滚都无法移除它们。回滚某个窗口就移除**它自己的**
  // 条目，可见值重新计算为最后一条存活的写入（或窗口前的基值）。
  //
  // 为什么不能只比较值：兄弟 agent 用 `Object.is` 相等的值覆盖同一键，那依然
  // 是一次真实写入，必须活过我们的回滚；而一个已被弃用窗口的影子绝不能重新
  // 浮现。值/戳比较表达不了这两件事，事件日志可以。
  //
  // 保留量有界：每键最多保存 “存活的不同窗口数 + 1 条永久条目”。
  // `trackPut` 只保留自己窗口的最新条目（移到顶部，维持最后写入顺序），
  // 压实（见 `compactHistory`）丢弃最上方永久写入之下的所有条目。
  private readonly keyHistories = new Map<string, { writes: StoreWrite[] }>();

  private historyFor(key: string) {
    let history = this.keyHistories.get(key);
    if (!history) {
      history = { writes: [] };
      this.keyHistories.set(key, history);
    }
    return history;
  }

  /**
   * 丢弃最上方未带标签（永久）写入之下的条目：未带标签的条目永远不会被回滚
   * 移除，因此它之下的条目已不可观测，留着只会让日志无界增长。
   */
  private compactHistory(history: { writes: StoreWrite[] }): void {
    let floor = -1;
    for (let i = history.writes.length - 1; i >= 0; i--) {
      if (history.writes[i].window === undefined) {
        floor = i;
        break;
      }
    }
    if (floor > 0) history.writes = history.writes.slice(floor);
  }

  /** 把某键的可见值重算为其最后一条存活的写入（或不存在）。 */
  private recompute(key: string, history: { writes: StoreWrite[] }): void {
    const top = history.writes.at(-1);
    // 日志条目与可见值共享同一份克隆（`put` / `trackPut` / `applyDelta` 都只
    // 克隆一次用于这两处，回滚依赖这个共享关系），所以这里直接引用即可。
    if (top) this.map.set(key, top.value);
    else this.map.delete(key);
    if (history.writes.length === 0) this.keyHistories.delete(key);
  }

  /** 在 `key` 下存储一个值。覆盖任何现有值。 */
  put(key: string, value: unknown): void {
    this.assertWritable(key, value);
    // 未跟踪（直接 API）写入：活过任何窗口的回滚。存进日志与 map 的是同一份
    // 克隆，因此调用方之后改动自己那个对象不会漏进存储。
    const stored = structuredClone(value);
    const history = this.historyFor(key);
    history.writes.push({ value: stored });
    this.compactHistory(history);
    this.map.set(key, stored);
  }

  /** 写入前防护：条数上限 + 单值大小上限，超限直接抛错（失败即保守）。 */
  private assertWritable(key: string, value: unknown): void {
    if (!this.map.has(key) && this.map.size >= MAX_STORE_KEYS) {
      throw new Error(`store write rejected: store limit reached (${MAX_STORE_KEYS} keys)`);
    }
    let serialized: string;
    try {
      // 字符串按原样计长：`JSON.stringify("x")` 会把引号也算进去，于是刚好
      // 触及上限的字符串会被误拒。
      serialized = typeof value === "string" ? value : JSON.stringify(value);
    } catch {
      throw new Error("store write rejected: value is not JSON-serializable");
    }
    if (Buffer.byteLength(serialized) > MAX_STORE_VALUE_BYTES) {
      throw new Error(
        `store write rejected: value serializes to ${Buffer.byteLength(serialized)} bytes (limit ${MAX_STORE_VALUE_BYTES})`,
      );
    }
  }

  /**
   * 存储一个值，并把该写入记录到 `deltaKey`（运行唯一的
   * `${runId}:${callIndex}` 字符串——见类文档）的每 agent 增量中。
   * 供 `createAgentStoreTools` 创建的每 agent 工具使用，
   * 这样每个 agent 的写入都能被记录并独立重放。
   */
  trackPut(key: string, value: unknown, deltaKey: string): void {
    // 非字符串 deltaKey 会把条目标成 window === undefined——即永久、不可回滚
    // ——并用 "undefined" 作为增量映射的键。直接拒绝。
    if (typeof deltaKey !== "string") {
      throw new TypeError(`trackPut requires a string deltaKey, got ${String(deltaKey)}`);
    }
    this.assertWritable(key, value);
    // 在任何状态变更之前克隆两份：第二次克隆若抛（恶意 getter），绝不能留下
    // 一次没有任何增量可回滚的活写入。
    const stored = structuredClone(value);
    const journaled = structuredClone(stored);
    const history = this.historyFor(key);
    // 只保留本窗口的最新条目并移到顶部：回滚会移除该窗口的**全部**条目，所以
    // 同窗口更早的条目永不可观测，而条目的位置必须反映最后写入顺序。这让每键
    // 日志的上界是“存活的不同窗口数（+1 条永久条目）”，即使写入交错也成立。
    history.writes = history.writes.filter((write) => write.window !== deltaKey);
    history.writes.push({ window: deltaKey, value: stored });
    this.map.set(key, stored);
    let delta = this.agentDeltas.get(deltaKey);
    if (!delta) {
      delta = {};
      this.agentDeltas.set(deltaKey, delta);
    }
    // 用 defineProperty 而非 `delta[key] = value`：键为 "__proto__" 时，
    // 普通赋值会触发 Object.prototype 的 __proto__ 访问器——对象值替换 delta
    // 的原型（原型污染），标量值静默丢弃，且该键永远不会成为自有可枚举属性，
    // 使 Object.entries/applyDelta/restore 重放与实时状态永久分歧。
    // 另用一份单独的克隆：`commitDelta` 会把 delta 交给调用方，它绝不能与存储
    // 状态共享引用。
    Object.defineProperty(delta, key, {
      value: journaled,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  /**
   * 取回 `key` 的**克隆**，缺失则为 `undefined`。调用方拿到的是自己的一份：
   * 就地改动这个引用绝不能漏进存储、journal 记录的增量，或之后回滚恢复的值。
   */
  get(key: string): unknown {
    return structuredClone(this.map.get(key));
  }

  /** `key` 是否存在于存储中。 */
  has(key: string): boolean {
    return this.map.has(key);
  }

  /** 返回全部条目的深拷贝纯对象快照。 */
  snapshot(): Record<string, unknown> {
    return structuredClone(Object.fromEntries(this.map));
  }

  /**
   * 提取并清除为 `deltaKey` 累积的写入增量。agent 完成后调用，
   * 取得它写入的键集合。该窗口的写入日志条目保留：已提交的写入现在是永久
   * 历史，之后的回滚不得移除它（恢复重放会重新施加它）。对同一键再次调用
   * `discardDelta` 是空操作——增量簿记已消失——所以已提交条目无法被回滚触达。
   */
  commitDelta(deltaKey: string): Record<string, unknown> {
    const delta = this.agentDeltas.get(deltaKey) ?? {};
    this.agentDeltas.delete(deltaKey);
    // 摘掉本窗口存活的日志条目（它们现在是永久历史），使同一 deltaKey 之下的
    // **后续**写入开启新的一代：对那一代的回滚绝不能移除已提交条目。
    for (const key of Object.keys(delta)) {
      const history = this.keyHistories.get(key);
      if (!history) continue;
      for (const write of history.writes) {
        if (write.window === deltaKey) write.window = undefined;
      }
      // 新摘掉的条目可能让更早的历史不可观测。
      this.compactHistory(history);
    }
    return delta;
  }

  /**
   * 撤销为 `deltaKey` 记录的写入并丢弃其簿记，不触碰其他键。用于重试尝试
   * 失败时：该尝试的写入绝不能继续在活动存储中可见（对并发兄弟的 store_get，
   * 或直接读 `store.get` 的脚本代码），也绝不能合并进同一调用后续尝试成功时
   * 记录的最终增量——否则失败尝试的变更会静默存活于实时状态，却缺席于重放
   * 重建的增量，使实时执行与重放永久不一致。
   *
   * 精确撤销语义：该尝试的条目从每个键的写入日志中移除，可见值重算为最后一条
   * **存活**的写入——并发兄弟之后的写入（即便 `Object.is` 相等）存活，未跟踪的
   * `put()` / 重放 `applyDelta()` 存活，而被遮蔽的早先窗口写入只在该窗口自身
   * 仍然存活或已提交时才重新浮现。
   *
   * `deltaKey` 从未写过任何内容（无可回滚）时为空操作。
   */
  discardDelta(deltaKey: string): void {
    // 防住 undefined/非字符串调用方：未带标签条目的 window 就是 undefined，
    // 用它去过滤会静默删掉永久历史。
    if (typeof deltaKey !== "string") return;
    const delta = this.agentDeltas.get(deltaKey);
    if (!delta) return;
    for (const key of Object.keys(delta)) {
      const history = this.keyHistories.get(key);
      if (!history) continue;
      history.writes = history.writes.filter((write) => write.window !== deltaKey);
      this.recompute(key, history);
    }
    this.agentDeltas.delete(deltaKey);
  }

  /**
   * 逐键合并写入增量：只改给出的键，不清除其他键。恢复重放时使用，
   * 按 callSeq 顺序应用的并行 agent 增量无论完成顺序如何都能正确累积。
   * 重放写入是**未带标签**的日志条目：它们不属于任何活窗口，任何窗口的回滚
   * 都不得移除它们。
   */
  applyDelta(delta: Record<string, unknown>): void {
    // 先全部克隆：中途克隆失败绝不能留下半个已施加的存储。
    const entries = Object.entries(delta).map(([k, v]) => [k, structuredClone(v)] as const);
    for (const [k, stored] of entries) {
      const history = this.historyFor(k);
      history.writes.push({ value: stored });
      this.compactHistory(history);
      this.map.set(k, stored);
    }
  }

  /** 以快照替换所有条目（完全重置）。恢复重放时优先 `applyDelta`——见上方 journal 集成。 */
  restore(snap: Record<string, unknown>): void {
    // 先清空前全部克隆：克隆失败必须让当前状态原样不动，而不是半个已恢复。
    const entries = Object.entries(snap).map(([k, v]) => [k, structuredClone(v)] as const);
    this.map.clear();
    this.keyHistories.clear();
    this.agentDeltas.clear();
    // 每条都种成未带标签（永久）的写入——同样克隆，避免调用方的快照对象别名进来。
    for (const [k, stored] of entries) {
      this.historyFor(k).writes.push({ value: stored });
      this.map.set(k, stored);
    }
  }

  /** 清除所有条目（运行结束时调用）。 */
  dispose(): void {
    this.map.clear();
    this.agentDeltas.clear();
    this.keyHistories.clear();
  }
}

/**
 * 创建归属于 `deltaKey` 的每 agent 存储工具。`deltaKey` 是运行唯一的
 * `${runId}:${callIndex}` 字符串（嵌套 `workflow()` 共享此存储时，
 * 为何仅裸 callIndex 不够：见 `SharedStore` 类文档）。由 `runWorkflow`
 * 内部使用，让每个 agent 的 put 被跟踪进存储的增量 journal，
 * 恢复时可逐键合并重放。
 */
export function createAgentStoreTools(store: SharedStore, deltaKey: string): ToolDefinition[] {
  const storePut = defineTool({
    name: "store_put",
    label: "Store Put",
    description:
      "Write a value to the shared run store. Any other agent in this workflow run can read it with store_get. Overwrites any existing value for the key. Note: when two parallel agents write the same key, the last write wins — no merge is performed.",
    promptSnippet: "Write a value to the shared store",
    parameters: Type.Object({
      key: Type.String({ description: "The key to store the value under." }),
      value: Type.Any({ description: "The value to store (any JSON-serializable value)." }),
    }),
    async execute(_id: string, params: { key: string; value: unknown }) {
      store.trackPut(params.key, params.value, deltaKey);
      return {
        content: [{ type: "text", text: `Stored value under key "${params.key}".` }],
        details: { key: params.key },
      };
    },
  }) as unknown as ToolDefinition;

  const storeGet = defineTool({
    name: "store_get",
    label: "Store Get",
    description:
      "Read a value from the shared run store previously written by store_put. Returns the stored value, or null when the key does not exist.",
    promptSnippet: "Read a value from the shared store",
    parameters: Type.Object({
      key: Type.String({ description: "The key to read." }),
    }),
    async execute(_id: string, params: { key: string }) {
      const found = store.has(params.key);
      const value = store.get(params.key);
      const text = found
        ? `Value for key "${params.key}": ${JSON.stringify(value)}`
        : `Key "${params.key}" not found in store.`;
      return {
        content: [{ type: "text", text }],
        details: { key: params.key, value: found ? value : null, found },
      };
    },
  }) as unknown as ToolDefinition;

  return [storePut, storeGet];
}
