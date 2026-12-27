/**
 * 版本化运行记录：变更单元格追加进事件日志，再原子提交一个小的索引头。
 *
 * 每个运行三个文件：
 * - `<runId>.json`——索引头：路由与状态字段、紧凑的 agent 计数/用量摘要、已提交字节
 *   边界、序号、世代、SHA-256 链尖。脚本、参数、日志、agent 行和结果不进索引头，
 *   只写在事件日志里。
 * - `<runId>.json.events.jsonl`——追加式增量日志，每行一条带链的 JSON 条目。
 * - `<runId>.json.bak`——上一次成功写入的头部镜像。
 *
 * 提交协议：先截断已提交边界之外的字节，再追加下一条链式条目并 flush，最后原子
 * rename 新头——rename 才是提交点。崩溃在 rename 之前时，读者忽略未提交的尾巴，
 * 下一个写者先截断再追加。头缺失或解析不了就回退 `.bak`；已提交日志被截断或哈希
 * 校验失败则直接报错退出，绝不静默回放更旧的已付费前缀。不是本文格式的记录（含
 * 其他格式版本）一律报错退出，不做迁移。
 */

import { createHash, randomUUID } from "node:crypto";
import { tallyAgentStatuses, type AgentStatusTally } from "../runtime/snapshot.js";
import { aggregateAgentUsage, agentUsageEquals, createEmptyAgentUsage, sumAgentUsage, type AgentUsage, type RunTokenUsage } from "../runtime/agent-usage.js";
import { type PersistenceFsLayer, readJsonWithBackupRecovery, writeJsonAtomicWithBackup } from "./fs.js";
import { INTERRUPTED_AGENT_CAUSE, settleInterruptedPersistedAgents } from "./agent-settlement.js";
import { WorkflowErrorCode } from "../runtime/errors.js";
import type { PersistedRunState, RunStatus } from "./run.js";
import { attemptUsageKey, type PersistedAttemptUsage, type PersistedCallFact } from "./call-facts.js";
import { encodeCheckpoint, type CommittedCheckpoint } from "./checkpoint.js";
import { encodeBranch, type BranchBaseline } from "./branch.js";
import { isInvalidation, type Invalidation } from "./invalidation.js";

function normalizeUsage(prior: RunTokenUsage | undefined): AgentUsage {
  return { ...createEmptyAgentUsage(), ...prior, cost: prior?.cost ?? 0,
    cacheRead: prior?.cacheRead ?? 0, cacheWrite: prior?.cacheWrite ?? 0 };
}
/** 列表/面板可用的轻量摘要：计数、活跃标签、检查点轮廓与聚合用量。 */
interface RunListFields {
  hasScript: boolean;
  costBudget?: number;
}

function listFields(state: PersistedRunState): RunListFields {
  const costBudget = state.costBudget;
  return {
    hasScript: !!state.script,
    costBudget: typeof costBudget === "number" && costBudget > 0 ? costBudget : undefined,
  };
}

interface RunSummary extends AgentStatusTally {
  list: RunListFields;
  activeLabels: string[];
  usage: ReturnType<typeof aggregateAgentUsage>;
}

// 摘要按记录对象缓存：同一对象（预览视图或还原后的完整记录）重复取摘要零重算。
const summaries = new WeakMap<PersistedRunState, RunSummary>();

export function runSummary(state: PersistedRunState): RunSummary {
  const cached = summaries.get(state);
  if (cached) return cached;
  const agents = Array.isArray(state.agents) ? state.agents.filter((a) => a && typeof a === "object") : [];
  const tally = tallyAgentStatuses(agents);
  const summary = {
    ...tally,
    activeLabels: agents.filter((a) => a.status === "running").map((a) => a.label),
    usage: aggregateAgentUsage(agents),
    list: listFields(state),
  };
  summaries.set(state, summary);
  return summary;
}

/** 列表与「保存为模板」只看摘要里的这一投影，不为它加载运行历史。 */
export function runListFields(state: PersistedRunState): RunListFields {
  return runSummary(state).list;
}

// 只有小的路由/状态字段属于索引。任意用户负载、脚本、检查点响应、
// agent 历史与结果留在日志里。
const INDEX_KEYS = new Set([
  "runId",
  "executionSeq",
  "workflowName",
  "status",
  "sessionId",
  "parentSessionId",
  "parentSessionFile",
  "startedAt",
  "updatedAt",
  "completedAt",
  "durationMs",
  "tokenUsage",
  "currentPhase",
  "pauseReason",
  "settlementBlocked",
  "stopRequested",
  "recoveryCallId",
  "errorCode",
  "resetHint",
  "autoReattach",
  "autoReattachAttempts",
]);

interface Head {
  format: typeof FORMAT;
  generation: string;
  bytes: number;
  sequence: number;
  hash: string;
  keys: string[];
  index: Record<string, unknown>;
  summary: RunSummary;
  pendingDelivery?: { kind: "complete" | "text"; deliveryId?: string };
}

// 投递标记在头里只放路由所需的最小信息；text 正文留在日志，经惰性 getter 取。
function markerIndex(marker: Head["pendingDelivery"]): Head["pendingDelivery"] {
  return marker ? { kind: marker.kind, deliveryId: marker.deliveryId } : undefined;
}

type Cell = string | string[] | Map<string, string>;
type Cells = Map<string, Cell>;

interface Delta {
  settleAgentsAt?: string;
  set: Record<string, unknown>;
  remove: string[];
  arrays: Record<string, { length: number; set: [number, unknown][] }>;
  objects?: Record<string, { set: Record<string, unknown>; remove: string[] }>;
}

interface Entry {
  generation: string;
  sequence: number;
  previous: string;
  delta: Delta;
}

interface Cached {
  generation: string;
  bytes: number;
  state: PersistedRunState;
  cells: Cells;
  size: number;
  stamp: string;
  hash: string;
}

// 防止旧写入者打开记录后把新的权威字段丢掉。
const FORMAT = "pi-workflow-run-v4";
// 完整记录缓存上限：8 条或 16 MiB 序列化权重（记账上限，非精确堆测量）。
const MAX_CACHE_ENTRIES = 8;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;

function isHead(value: unknown): value is Head {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (value as Head).format === FORMAT;
}

function validateRecord(record: unknown): Head {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid run record");
  if (!isHead(record)) throw new Error("Unsupported run record format");
  if (
    !Number.isSafeInteger(record.bytes) ||
    record.bytes <= 0 ||
    !Number.isSafeInteger(record.sequence) ||
    record.sequence <= 0 ||
    typeof record.generation !== "string" ||
    typeof record.hash !== "string" ||
    !record.index ||
    typeof record.index.runId !== "string" ||
    !record.summary ||
    !Array.isArray(record.keys) ||
    record.keys.some((key) => typeof key !== "string")
  )
    throw new Error("Invalid run record head");
  return record;
}

function readRecord(fs: PersistenceFsLayer, path: string, committed = true): Head | null {
  if (!committed) {
    const record = readJsonWithBackupRecovery<unknown>(fs, path);
    return record === null ? null : validateRecord(record);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (fs.existsSync(`${path}.bak`)) throw new Error("Committed run head is missing; backup may be stale", { cause: error });
    return null;
  }
  return validateRecord(JSON.parse(raw));
}

function digest(line: string): string {
  return createHash("sha256").update(line).digest("hex");
}

// 把状态拆成可比较的单元格：标量与数组各自转换成一个 JSON 串，纯对象转换成由逐键 JSON 串
// 组成的 Map。增量比较因此按单元格进行，而不是逐字节比较。
function cellsOf(state: PersistedRunState): Cells {
  const cells: Cells = new Map();
  for (const [key, value] of Object.entries(state)) {
    if (value === undefined) continue;
    if (Array.isArray(value))
      cells.set(
        key,
        value.map((v) => JSON.stringify(v) ?? "null"),
      );
    else if (
      value &&
      typeof value === "object" &&
      Object.getPrototypeOf(value) === Object.prototype &&
      typeof (value as { toJSON?: unknown }).toJSON !== "function"
    ) {
      const entries = Object.entries(value).flatMap(([name, item]) => {
        const json = JSON.stringify(item);
        return json === undefined ? [] : [[name, json] as const];
      });
      cells.set(key, new Map(entries));
    } else cells.set(key, JSON.stringify(value));
  }
  return cells;
}

function deltaOf(before: Cells, after: Cells): Delta {
  const delta: Delta = { set: Object.create(null), remove: [], arrays: Object.create(null) };
  for (const key of before.keys()) if (!after.has(key)) delta.remove.push(key);
  for (const [key, value] of after) {
    const old = before.get(key);
    if (value === old) continue;
    if (Array.isArray(value)) {
      const prior = Array.isArray(old) ? old : [];
      const set: [number, unknown][] = [];
      for (let i = 0; i < value.length; i++) if (value[i] !== prior[i]) set.push([i, JSON.parse(value[i])]);
      if (!Array.isArray(old) || value.length !== prior.length || set.length)
        delta.arrays[key] = { length: value.length, set };
    } else if (value instanceof Map) {
      const prior = old instanceof Map ? old : new Map();
      const set: Record<string, unknown> = Object.create(null);
      const remove = [...prior.keys()].filter((name) => !value.has(name));
      for (const [name, json] of value) if (prior.get(name) !== json) set[name] = JSON.parse(json);
      if (!(old instanceof Map)) delta.set[key] = {};
      if (remove.length || Object.keys(set).length) {
        const objects: NonNullable<Delta["objects"]> = delta.objects ?? Object.create(null);
        objects[key] = { set, remove };
        delta.objects = objects;
      }
    } else delta.set[key] = JSON.parse(value);
  }
  return delta;
}

function applyDelta(state: Record<string, unknown>, delta: Delta): void {
  if (delta.settleAgentsAt)
    state.agents = settleInterruptedPersistedAgents(
      Array.isArray(state.agents) ? state.agents : [],
      INTERRUPTED_AGENT_CAUSE,
      delta.settleAgentsAt,
    );
  for (const key of delta.remove) delete state[key];
  for (const [key, value] of Object.entries(delta.set))
    Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true });
  for (const [key, patch] of Object.entries(delta.objects ?? {})) {
    const value =
      Object.hasOwn(state, key) && state[key] && typeof state[key] === "object" && !Array.isArray(state[key])
        ? (state[key] as Record<string, unknown>)
        : {};
    for (const name of patch.remove) delete value[name];
    for (const [name, item] of Object.entries(patch.set))
      Object.defineProperty(value, name, { value: item, writable: true, enumerable: true, configurable: true });
    Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true });
  }
  for (const [key, patch] of Object.entries(delta.arrays)) {
    if (!Number.isSafeInteger(patch.length) || patch.length < 0) throw new Error("Invalid run array length");
    const value = Object.hasOwn(state, key) && Array.isArray(state[key]) ? (state[key] as unknown[]) : [];
    value.length = patch.length;
    for (const [index, item] of patch.set) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= patch.length)
        throw new Error("Invalid run array index");
      value[index] = item;
    }
    Object.defineProperty(state, key, { value, writable: true, enumerable: true, configurable: true });
  }
}

export function createRunRecordStore(fs: PersistenceFsLayer) {
  const cache = new Map<string, Cached>();
  const logPath = (path: string) => `${path}.events.jsonl`;
  function logStamp(path: string): string {
    const s = fs.statSync(logPath(path));
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  }
  function remember(path: string, head: Head, state: PersistedRunState, cells: Cells): void {
    cache.delete(path);
    const size =
      [...cells.values()].reduce(
        (n, v) => n + (typeof v === "string" ? v.length * 2 : [...v.values()].reduce((s, x) => s + x.length * 2, 0)),
        0,
      ) * 2;
    if (size <= MAX_CACHE_BYTES)
      cache.set(path, {
        generation: head.generation,
        bytes: head.bytes,
        state,
        cells,
        size,
        stamp: logStamp(path),
        hash: head.hash,
      });
    let total = [...cache.values()].reduce((n, v) => n + v.size, 0);
    while (cache.size > MAX_CACHE_ENTRIES || total > MAX_CACHE_BYTES) {
      const key = cache.keys().next().value as string;
      total -= cache.get(key)?.size ?? 0;
      cache.delete(key);
    }
  }
  function hydrate(path: string, head: Head): PersistedRunState {
    if (
      !Number.isSafeInteger(head.bytes) ||
      head.bytes <= 0 ||
      !Number.isSafeInteger(head.sequence) ||
      head.sequence <= 0
    )
      throw new Error("Invalid run commit boundary");
    const cached = cache.get(path);
    if (
      cached?.generation === head.generation &&
      cached.bytes === head.bytes &&
      cached.hash === head.hash &&
      cached.stamp === logStamp(path)
    ) {
      // LRU：命中即移到最新位置。
      cache.delete(path);
      cache.set(path, cached);
      return cached.state;
    }
    const fd = fs.openSync(logPath(path), "r");
    let raw: string;
    try {
      if (fs.statSync(logPath(path)).size < head.bytes) throw new Error("Truncated committed run log");
      const bytes = Buffer.alloc(head.bytes);
      let read = 0;
      while (read < bytes.length) {
        const n = fs.readSync(fd, bytes, read, bytes.length - read, read);
        if (!n) throw new Error("Truncated committed run log");
        read += n;
      }
      raw = bytes.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    if (!raw.endsWith("\n")) throw new Error("Incomplete committed run entry");
    const state: Record<string, unknown> = {};
    let previous = "",
      sequence = 0;
    for (const line of raw.slice(0, -1).split("\n")) {
      const entry = JSON.parse(line) as Entry;
      if (entry.generation !== head.generation || entry.sequence !== ++sequence || entry.previous !== previous)
        throw new Error("Invalid run log chain");
      applyDelta(state, entry.delta);
      previous = digest(line);
    }
    if (previous !== head.hash || sequence !== head.sequence || state.runId !== head.index.runId)
      throw new Error("Run commit mismatch");
    const result = state as unknown as PersistedRunState;
    remember(path, head, result, cellsOf(result));
    return result;
  }

  /** 读出完整记录；已提交日志损坏时直接报错退出（抛错），绝不回放更旧前缀。 */
  function materialize(path: string, record: Head | null): PersistedRunState | null {
    return record ? structuredClone(hydrate(path, record)) : null;
  }

  function read(path: string, committed = true): PersistedRunState | null {
    return materialize(path, readRecord(fs, path, committed));
  }

  /** 只读路由元数据，不加载完整历史；非索引字段用惰性 getter。 */
  function peek(path: string, committed = true): PersistedRunState | null {
    const record = readRecord(fs, path, committed);
    return record ? preview(path, record) : null;
  }

  function preview(path: string, record: Head): PersistedRunState {
    const head = validateRecord(record);
    const index = head.index;
    const view = { ...index } as unknown as PersistedRunState;
    // getter 只闭包小头与路径，绝不闭包还原后的完整状态。
    // 枚举/展开保留完整记录 API，既有消费方无感。
    for (const key of head.keys)
      if (!Object.hasOwn(index, key))
        Object.defineProperty(view, key, {
          enumerable: true,
          configurable: true,
          get: () => structuredClone((hydrate(path, head) as unknown as Record<string, unknown>)[key]),
        });
    // 路由待投递标记不需要加载结果。
    if (head.pendingDelivery) {
      const marker = { ...head.pendingDelivery };
      if (marker.kind === "text")
        Object.defineProperty(marker, "text", {
          enumerable: true,
          get: () => {
            const full = hydrate(path, head).pendingDelivery;
            return full?.kind === "text" ? full.text : undefined;
          },
        });
      Object.defineProperty(view, "pendingDelivery", {
        value: marker,
        enumerable: true,
        configurable: true,
      });
    }
    summaries.set(view, head.summary);
    return view;
  }

  function commit(
    path: string,
    head: Head | undefined,
    delta: Delta,
    fields: Pick<Head, "keys" | "index" | "summary" | "pendingDelivery">,
  ): Head {
    const entry: Entry = {
      generation: head?.generation ?? randomUUID(),
      sequence: (head?.sequence ?? 0) + 1,
      previous: head?.hash ?? "",
      delta,
    };
    const line = JSON.stringify(entry);
    if (head) {
      const size = fs.statSync(logPath(path)).size;
      if (size < head.bytes) throw new Error("Truncated committed run log");
      // 丢弃上一次崩溃留下的未提交尾巴，再追加。
      if (size > head.bytes) fs.truncateSync(logPath(path), head.bytes);
    }
    fs.writeFileSync(logPath(path), `${line}\n`, { flag: head ? "a" : "w", flush: true });
    const next: Head = {
      ...fields,
      format: FORMAT,
      generation: entry.generation,
      bytes: (head?.bytes ?? 0) + Buffer.byteLength(line) + 1,
      sequence: entry.sequence,
      hash: digest(line),
    };
    // 头的原子 rename 是提交点。
    try {
      writeJsonAtomicWithBackup(fs, path, next);
    } catch (error) {
      // 确认失败并不能证明 rename 没有提交。
      const observed = readRecord(fs, path);
      if (!observed || observed.generation !== next.generation || observed.sequence !== next.sequence ||
          observed.hash !== next.hash || observed.bytes !== next.bytes) throw error;
      hydrate(path, observed);
    }
    cache.delete(path);
    return next;
  }

  function appendExecutionFact(path: string, key: "callFacts" | "checkpoints" | "invalidations" | "attemptUsage", fact: PersistedCallFact | CommittedCheckpoint | Invalidation | PersistedAttemptUsage, head: Head | null): RunTokenUsage | undefined {
    if (!head) throw new Error("Execution fact requires a committed execution head");
    const prior = hydrate(path, head);
    const settlement = key === "callFacts" && "kind" in fact &&
      ["attempt-settled", "attempt-not-dispatched", "host-gate-settled"].includes(fact.kind);
    if ((key !== "attemptUsage" && !settlement && prior.status !== "running") || prior.executionSeq !== ("byExecutionSeq" in fact ? fact.byExecutionSeq : fact.executionSeq)) {
      throw new Error("Execution fact requires the active execution generation");
    }
    let json: string;
    let tokenUsage: RunTokenUsage | undefined;
    if ("usage" in fact) {
      const id = attemptUsageKey(fact);
      const existing = prior.attemptUsage?.find((row) => attemptUsageKey(row) === id);
      if (existing) {
        if (!agentUsageEquals(existing.usage, fact.usage)) throw new Error("Conflicting final attempt usage");
        return prior.tokenUsage;
      }
      if (!prior.callFacts?.some((row) => row.kind === "attempt-started" && row.usageTracked && attemptUsageKey(row) === id)) {
        throw new Error("Usage has no matching tracked attempt");
      }
      const { input, output, cacheRead, cacheWrite, total, cost } = fact.usage;
      if (![input, output, cacheRead, cacheWrite, total, cost].every((value) => Number.isFinite(value) && value >= 0)) {
        throw new Error("Invalid final attempt usage");
      }
      tokenUsage = sumAgentUsage(normalizeUsage(prior.tokenUsage), fact.usage);
      json = JSON.stringify(fact);
    } else if ("settlement" in fact) {
      const sameCall = (row: PersistedCallFact) => row.frameId === fact.runId && row.callIndex === fact.index && row.executionSeq === fact.executionSeq;
      const facts = prior.callFacts ?? [];
      let admission: PersistedCallFact | undefined;
      let attempt: PersistedCallFact | undefined;
      let gate: PersistedCallFact | undefined;
      for (let i = facts.length - 1; i >= 0; i--) {
        const row = facts[i];
        if (!sameCall(row)) continue;
        if (row.kind === "accepted") { admission = row; break; }
        if (row.kind === "attempt-started") attempt ??= row;
        if (row.kind === "host-gate-started" && row.attemptSeq === fact.attemptSeq) gate ??= row;
      }
      if (admission?.kind !== "accepted" || admission.hash !== fact.hash || attempt?.kind !== "attempt-started" ||
          attempt.attemptSeq !== fact.attemptSeq || Boolean(gate) !== Boolean(fact.hostGate) ||
          (fact.hostGate && fact.hostGate.fingerprint !== fact.hash)) {
        throw new Error("Checkpoint has no matching call, attempt or Host Gate evidence");
      }
      if (prior.checkpoints?.some((row) => row.executionSeq === fact.executionSeq && row.runId === fact.runId && row.index === fact.index)) {
        throw new Error("Call already committed in this execution generation");
      }
      json = encodeCheckpoint(fact);
    } else {
      if (key === "invalidations" && (!isInvalidation(fact) || fact.reason === "rerun")) throw new Error("Invalid live replacement decision");
      json = JSON.stringify(fact);
    }
    const cells = cache.get(path)?.cells ?? cellsOf(prior);
    const history = cells.get(key) ?? [];
    if (!Array.isArray(history)) throw new Error(`Invalid committed ${key}`);
    const slot = history.length;
    const delta: Delta = {
      set: tokenUsage ? { tokenUsage } : {}, remove: [], arrays: { [key]: { length: slot + 1, set: [[slot, JSON.parse(json)]] } },
    };
    const next = commit(path, head, delta, {
      keys: [...new Set([...head.keys, key, ...Object.keys(delta.set)])],
      index: tokenUsage ? { ...head.index, tokenUsage } : head.index,
      summary: head.summary, pendingDelivery: head.pendingDelivery,
    });
    // 只更新新事实及相应投影，不重新序列化已有结果或 agent 历史。
    history.push(json);
    cells.set(key, history);
    if (tokenUsage) cells.set("tokenUsage", cellsOf({ tokenUsage } as PersistedRunState).get("tokenUsage")!);
    applyDelta(prior as unknown as Record<string, unknown>, delta);
    remember(path, next, prior, cells);
    return tokenUsage;
  }

  function save(path: string, state: PersistedRunState, admission?: Invalidation, initial?: { branch?: BranchBaseline }, previous = readRecord(fs, path)): void {
    const head = previous ?? undefined;
    const prior = previous ? hydrate(path, previous) : undefined;
    const before = prior ? (cache.get(path)?.cells ?? cellsOf(prior)) : new Map();
    // 展示快照不能添加、删除或回退已经提交的执行事实。
    const usageIsCommitted = before.has("attemptUsage") || prior?.tokenUsage?.incomplete;
    let tokenUsage = usageIsCommitted ? prior?.tokenUsage : state.tokenUsage;
    // 结算器可将统计标为不完整，但不能用展示数字替换已确认的累计。
    if (state.tokenUsage?.incomplete) tokenUsage = { ...normalizeUsage(tokenUsage), incomplete: true };
    const after = cellsOf({ ...state, tokenUsage, callFacts: undefined, attemptUsage: undefined,
      checkpoints: undefined, invalidations: undefined, branch: undefined });
    for (const key of ["callFacts", "attemptUsage", "checkpoints", "invalidations", "branch"]) {
      const facts = before.get(key);
      if (facts !== undefined) after.set(key, facts);
    }
    if (initial) {
      if (previous || state.executionSeq !== 0 || state.status !== "running") throw new Error("Invalid initial execution admission");
      after.set("callFacts", []);
      if (initial.branch) after.set("branch", encodeBranch(initial.branch, state.runId));
    }
    if (admission) {
      const list = before.get("invalidations") ?? [];
      if (!Array.isArray(list) || !isInvalidation(admission) || admission.reason !== "rerun" ||
          !prior || prior.runId !== state.runId || state.status !== "running" || admission.byExecutionSeq !== state.executionSeq ||
          admission.byExecutionSeq !== (prior.executionSeq ?? 0) + 1) throw new Error("Invalid rerun admission");
      after.set("invalidations", [...list, JSON.stringify(admission)]);
    }
    const delta = deltaOf(before, after);
    const next = commit(path, head, delta, {
      keys: [...after.keys()],
      index: Object.fromEntries(
        [...after]
          .filter(([key]) => INDEX_KEYS.has(key))
          .map(([key, value]) => [
            key,
            value instanceof Map
              ? Object.fromEntries([...value].map(([name, json]) => [name, JSON.parse(json)]))
              : Array.isArray(value)
                ? value.map((json) => JSON.parse(json))
                : JSON.parse(value),
          ]),
      ),
      summary: runSummary(state),
      pendingDelivery: markerIndex(state.pendingDelivery),
    });
    // 内部缓存的记录绝不外泄；在内存里复用未变的单元格。
    const copy = (head ? prior : {}) as unknown as Record<string, unknown>;
    applyDelta(copy, delta);
    remember(path, next, copy as unknown as PersistedRunState, after);
  }

  /** 合并投递/归属/reattach 计数小字段，不加载完整运行历史。 */
  function updateMetadata(
    path: string,
    patch: Partial<Pick<PersistedRunState, "sessionId" | "pendingDelivery" | "autoReattachAttempts">>,
    expectedDeliveryId?: string,
    record = readRecord(fs, path),
  ): boolean {
    if (!record) return false;
    if (expectedDeliveryId !== undefined && record.pendingDelivery?.deliveryId !== expectedDeliveryId) return false;
    const updated = { ...patch, updatedAt: new Date().toISOString() };
    const after = cellsOf(updated as PersistedRunState);
    const delta = deltaOf(new Map(Object.keys(updated).map((key) => [key, "null"])), after);
    const index = { ...record.index };
    for (const [key, value] of Object.entries(updated))
      if (INDEX_KEYS.has(key)) {
        if (value === undefined) delete index[key];
        else index[key] = value;
      }
    const keys = new Set(record.keys);
    for (const key of Object.keys(updated))
      if (after.has(key)) keys.add(key);
      else keys.delete(key);
    commit(path, record, delta, {
      summary: record.summary,
      index,
      keys: [...keys],
      pendingDelivery: Object.hasOwn(patch, "pendingDelivery")
        ? markerIndex(patch.pendingDelivery)
        : record.pendingDelivery,
    });
    return true;
  }

  /** 在调用方的运行租约下，用一条日志增量结算无归属的 agent（启动校正）。 */
  function settleInterrupted(path: string, record = readRecord(fs, path)): boolean {
    if (!record) return false;
    const head = record;
    const status = head.index.status as RunStatus;
    const summary = head.summary;
    const blocked = head.index.settlementBlocked;
    if (status !== "running" && !blocked && !(status === "detached" && summary.active > 0)) return false;
    const endedAt = new Date().toISOString();
    const next = status === "running" ? {
      status: "aborted" as const, error: "workflow interrupted", errorCode: WorkflowErrorCode.WORKFLOW_INTERRUPTED, completedAt: endedAt,
    } : { status };
    const set = { ...next, updatedAt: endedAt };
    const remove = status === "running" ? ["settlementBlocked", "pauseReason", "resetHint", "recoveryCallId"] : ["settlementBlocked"];
    // 只有新格式的开始事实承诺有终值回执；进程退出时未收到回执的账不能当成零。
    const prior = head.keys.includes("callFacts") ? hydrate(path, head) : undefined;
    const receipts = new Set(prior?.attemptUsage?.map(attemptUsageKey));
    if (prior?.callFacts?.some((row) => row.kind === "attempt-started" && row.usageTracked && !receipts.has(attemptUsageKey(row)))) {
      Object.assign(set, { tokenUsage: { ...normalizeUsage(prior.tokenUsage), incomplete: true as const } });
    }
    const index: Record<string, unknown> = { ...head.index, ...set };
    for (const key of remove) delete index[key];
    commit(
      path,
      head,
      { set, remove, arrays: {}, settleAgentsAt: endedAt },
      {
        keys: [...new Set([...head.keys, ...Object.keys(set), "agents"])].filter((key) => !remove.includes(key)),
        index,
        summary: {
          ...summary,
          active: 0,
          running: 0,
          queued: 0,
          skipped: summary.skipped + summary.active,
          activeLabels: [],
        },
        pendingDelivery: head.pendingDelivery,
      },
    );
    return true;
  }

  return {
    read,
    materialize,
    readCommittedRecord: (path: string) => readRecord(fs, path),
    peek,
    preview,
    save,
    appendCallFact: (path: string, fact: PersistedCallFact, head = readRecord(fs, path)) => appendExecutionFact(path, "callFacts", fact, head),
    commitAttemptUsage(path: string, receipt: PersistedAttemptUsage, head = readRecord(fs, path)): RunTokenUsage {
      const usage = appendExecutionFact(path, "attemptUsage", receipt, head);
      if (!usage) throw new Error("Committed attempt usage has no aggregate");
      return { ...usage };
    },
    commitCheckpoint: (path: string, checkpoint: CommittedCheckpoint, head = readRecord(fs, path)) => appendExecutionFact(path, "checkpoints", checkpoint, head),
    appendInvalidation: (path: string, decision: Invalidation, head = readRecord(fs, path)) => appendExecutionFact(path, "invalidations", decision, head),
    updateMetadata,
    settleInterrupted,
    forget: (path: string) => cache.delete(path),
    logPath,
  };
}
