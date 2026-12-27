/**
 * 脚本执行沙箱（worker 线程端）。
 *
 * 在独立 worker 线程里建 vm context，把脚本包（含 DETERMINISM_PRELUDE 的
 * async IIFE）投进去跑。宿主经 workerData 传入脚本包与可序列化全局
 * （args / cwd / budget 总值），函数型全局在这里按名字表造桩：
 *
 *  - `await` 型 RPC（agent / phase / workflow / verify / judgePanel /
 *    completenessCheck）：postMessage 给宿主，宿主跑真实实现，回传结果或序列化错误。
 *  - `log`：投递即返回，消息通道 FIFO 保证顺序，脚本不用等。
 *  - 本地实现（parallel / pipeline / retry / gate / loopUntilDry）：参数是脚本里
 *    定义的函数，跨线程无法序列化，只能留在这里执行；它们调 `agent()` 时自然经桩回宿主。
 *  - `budget.spent()` / `remaining()` / `spentCost()` / `remainingCost()`：同步 RPC，
 *    走 SharedArrayBuffer + Atomics 取宿主的实时值，脚本侧仍是同步语义。
 *
 * 边界：本文件跑在 worker 线程里，不是独立进程。vm 和 Worker `resourceLimits`
 * 保证确定性、阻止同步死循环；脚本仍能通过 `agent()` 用到宿主工具。vm context
 * 是 `Object.create(null)`，同步超时 1000ms，Worker 内不注入 fs/env。真逃出 vm
 * realm 也只是在这个线程里（与宿主同进程地址空间）。
 */

import { WORK_RPCS } from "../contract/capabilities.js";
import { parentPort, workerData } from "node:worker_threads";
import { AsyncLocalStorage } from "node:async_hooks";
import vm from "node:vm";
import { isRunFatalError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { assertAgentCallOptions } from "./call-options.js";
import {
  rehydrateErrorInWorker,
  serializeWorkerFailure,
  type SerializedWorkerError,
} from "./error-wire.js";
import {
  decodeSyncValue,
  SYNC_STATE_IDLE,
  SYNC_STATE_REQUEST,
  SYNC_STATE_RESPONSE,
  syncHeader,
  syncPayload,
  type BudgetSyncFn,
} from "./sync-protocol.js";

export interface ScriptWorkerData {
  /** 加过包裹的脚本源码，即 DETERMINISM_PRELUDE 与 async IIFE 的组合。 */
  wrapped: string;
  /** 数据型全局：args / cwd / budget 总值等（不含函数）。 */
  globals: {
    args?: unknown;
    cwd?: string;
    budgetTotal?: number | null;
    budgetCostTotal?: number | null;
  };
  /** 用于 diagnostics 的脚本名。 */
  metaName: string;
  /** 宿主创建的同步 RPC 共享内存（i32[0]=seq,i32[1]=state,i32[2]=len；payload 从字节 16 起）。 */
  syncBuffer: SharedArrayBuffer;
}

declare global {
  interface WorkerGlobalScope {
    postMessage(message: unknown): void;
  }
}

const port = parentPort as NonNullable<typeof parentPort>;
if (!port) {
  throw new Error("script-worker must be run as a worker_threads target");
}
const data: ScriptWorkerData = workerData as ScriptWorkerData;

interface WorkerCallRequest {
  type: "call";
  id: number;
  fn: string;
  args: unknown[];
  /** 这次调用落在 worker 侧 parallel()/pipeline() 的同步分发窗口里时带上窗口号。 */
  fanout?: number;
  overlappingWork?: true;
}

interface SyncRequest {
  type: "sync-request";
  id: number;
  fn: BudgetSyncFn;
}
/* ------------------------------------------------------------------ */
/* 同步 RPC 通道（budget.spent/remaining/spentCost/remainingCost）     */
/* ------------------------------------------------------------------ */

const syncBuffer = data.syncBuffer;
const syncView = syncHeader(syncBuffer);
const syncPayloadBytes = syncPayload(syncBuffer);

let syncSeq = 0;

function syncCall(fn: BudgetSyncFn): number {
  syncSeq++;
  Atomics.store(syncView, 0, syncSeq);
  Atomics.store(syncView, 1, SYNC_STATE_REQUEST);
  Atomics.notify(syncView, 1);
  port.postMessage({ type: "sync-request", id: syncSeq, fn } satisfies SyncRequest);

  // 宿主从消息体读出 fn 后同步执行预算读取（耗时在微秒级），再把数值写回 SAB。下面等待宿主
  // 写回响应：正常情况立即返回；若宿主被长任务占住，最多等待 30 秒，超时则按剩余预算为 0
  // 处理。预算只是软性限制，归零只会让脚本不再运行，不会抛错，与宿主侧不抛异常的约定一致。
  while (Atomics.load(syncView, 1) !== SYNC_STATE_RESPONSE) {
    const waited = Atomics.wait(syncView, 1, SYNC_STATE_REQUEST, 30_000);
    if (waited === "timed-out") break;
  }
  if (Atomics.load(syncView, 1) !== SYNC_STATE_RESPONSE) return 0;
  const len = Math.max(0, Math.min(syncView[2], syncPayloadBytes.byteLength));
  const json = new TextDecoder().decode(syncPayloadBytes.subarray(0, len));
  Atomics.store(syncView, 1, SYNC_STATE_IDLE);
  return decodeSyncValue(json);
}

/* ------------------------------------------------------------------ */
/* 异步 RPC 桩                                                         */
/* ------------------------------------------------------------------ */

// 错误线格式与两端编解码住在 ./error-wire.js（宿主/worker 共用单源）。

interface CallResultMessage {
  type: "call-result";
  id: number;
  ok: boolean;
  value?: unknown;
  error?: SerializedWorkerError;
}

const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; work: boolean }>();
let pendingWork = 0;
let callSeq = 0;
let fanoutSerial = 0;
interface WorkerFanout {
  id: number;
  parent?: WorkerFanout;
  calls: Set<Promise<unknown>>;
  cancelled: boolean;
  closed: boolean;
}
const currentFanout = new AsyncLocalStorage<WorkerFanout>();

function callRequest(id: number, fn: string, args: unknown[], overlappingWork?: true): WorkerCallRequest {
  return { type: "call", id, fn, args, fanout: currentFanout.getStore()?.id, overlappingWork };
}

port.on("message", (message: CallResultMessage | unknown) => {
  const msg = message as CallResultMessage;
  if (!msg || msg.type !== "call-result") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (entry.work) pendingWork--;
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(rehydrateErrorInWorker(msg.error));
});

/** await 型 RPC：等待宿主执行并回传结果。 */
function call<T = unknown>(fn: string, args: unknown[]): Promise<T> {
  const scope = currentFanout.getStore();
  for (let batch = scope; batch; batch = batch.parent) {
    if (batch.cancelled || batch.closed) {
      return Promise.reject(rehydrateErrorInWorker({
        name: "WorkflowError", code: WorkflowErrorCode.FANOUT_CANCELLED, origin: "runtime", message: "fan-out is closed",
      }));
    }
  }
  const id = ++callSeq;
  const result = new Promise<T>((resolve, reject) => {
    const work = WORK_RPCS.has(fn);
    const overlappingWork = work && pendingWork > 0 ? true : undefined;
    if (work) pendingWork++;
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, work });
    try {
      port.postMessage(callRequest(id, fn, args, overlappingWork));
    } catch (error) {
      pending.delete(id);
      if (work) pendingWork--;
      throw error;
    }
  });
  for (let batch = scope; batch; batch = batch.parent) {
    const calls = batch.calls;
    calls.add(result);
    const remove = () => calls.delete(result);
    void result.then(remove, remove);
  }
  return result;
}

/** void 型 RPC：不等待响应，FIFO 保序传递（log 用）。 */
function callVoid(fn: string, args: unknown[]): void {
  const id = ++callSeq;
  void port.postMessage({ type: "call", id, fn, args } satisfies WorkerCallRequest);
}

/* ------------------------------------------------------------------ */
/* 本地原语（接收脚本内函数的组合子）                                   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 组装 vm context 并执行                                              */
/* ------------------------------------------------------------------ */

// 安全设计：所有脚本可见函数都在 vm context 内创建，而不是定义在
// worker realm 后注入。理由：注入的函数其 .constructor 指向 worker 的
// Function——脚本拿到它即可用 `fn.constructor.constructor("return process")`
// 逃出 vm realm，进而访问与此 worker 共享同一进程的宿主环境（env/fs）。
// 改为 context 内工厂闭包捕获 bridge 后，桩的 .constructor 是 vm realm 的
// Function，而 bridge 引用被闭包封存、脚本无法反射触及；即便 realm 被攻破，
// 得到的也只是 vm realm 自身（无 process/require/模块），逃逸链在 realm
// 内终止。再加上 Worker resourceLimits（堆上限）与同步 1000ms 超时，
// 形成「线程 + vm」双层事故隔离——仍不是 OS 进程隔离。

const bridgeStubFactory = new vm.Script(`
(bridge, data) => {
  const g = globalThis;
  g.args = data.args;
  g.cwd = data.cwd;
  g.process = Object.freeze({ cwd: () => data.cwd });
  g.budget = Object.freeze({
    total: data.budgetTotal ?? null,
    spent: () => bridge.sync("spent"),
    remaining: () => bridge.sync("remaining"),
    costTotal: data.budgetCostTotal ?? null,
    spentCost: () => bridge.sync("spentCost"),
    remainingCost: () => bridge.sync("remainingCost"),
  });
  g.agent = (prompt, opts) => {
    // 宿主侧是 RPC，那边抛出的错误到这里只剩 rejected promise；只有在 vm 内同步抛，
    // fire-and-forget 的调用（void agent(...)）才会立刻失败而不是静默继续。
    bridge.assertOptions(opts);
    return bridge.call("agent", [prompt, opts]);
  };
  g.phase = (title, phaseOptions) => bridge.call("phase", [title, phaseOptions]);
  g.workflow = (nameOrScript, args) => bridge.call("workflow", [nameOrScript, args]);
  g.verify = (item, opts) => bridge.call("verify", [item, opts]);
  g.judgePanel = (candidates, opts) => bridge.call("judgePanel", [candidates, opts]);
  g.completenessCheck = (taskArgs, results) => bridge.call("completenessCheck", [taskArgs, results]);
  g.parallel = bridge.local("parallel");
  g.parallelSettled = bridge.local("parallelSettled");
  g.pipeline = bridge.local("pipeline");
  g.retry = bridge.local("retry");
  g.gate = bridge.local("gate");
  g.loopUntilDry = bridge.local("loopUntilDry");
  g.log = (message) => bridge.void("log", [message]);
}
`);

// codeGeneration 关字符串/WASM 动态代码：禁止 eval 与 new Function，减少非确定性
// 旁路面。仍不是安全沙箱；外部编译的 vm.Script（prelude + 用户 body）照常跑。
const context = vm.createContext(Object.assign(Object.create(null), {}), {
  codeGeneration: { strings: false, wasm: false },
});

// 在 worker realm 调用 context 内工厂：桥（含 worker realm 的 call/void/sync）
// 作为参数进入，被桩闭包捕获；脚本可见的全局只有上述桩。
// 桥对象：跨 realm 的通信闭包（worker realm 函数）。脚本无法拿到它——桩函数
// 在 vm context 内创建、以闭包引用桥，脚本只能调用桩、不能反射到闭包变量。
const bridge: {
  call: (fn: string, args: unknown[]) => Promise<unknown>;
  void: (fn: string, args: unknown[]) => void;
  sync: (fn: BudgetSyncFn) => number;
  assertOptions: (opts: unknown) => void;
  local: (name: string) => unknown;
} = {
  call: (fn, args) => call(fn, args),
  void: (fn, args) => callVoid(fn, args),
  sync: (fn) => syncCall(fn),
  // 同步抛出的选项校验（宿主侧的同一份实现在 RPC 里只能变成 rejected promise）。
  assertOptions: (opts) => {
    if (opts !== null && typeof opts === "object") {
      assertAgentCallOptions(opts as { timeoutMs?: unknown; retries?: unknown });
    }
  },
  local: (name) => {
    if (name === "parallel") return parallelLocal;
    if (name === "parallelSettled") return parallelSettledLocal;
    if (name === "pipeline") return pipelineLocal;
    if (name === "retry") return retryLocal;
    if (name === "gate") return gateLocal;
    if (name === "loopUntilDry") return loopUntilDryLocal;
    return undefined;
  },
};
bridgeStubFactory.runInContext(context, { timeout: 1000 })(bridge, {
  args: data.globals.args,
  cwd: data.globals.cwd ?? process.cwd(),
  budgetTotal: data.globals.budgetTotal ?? null,
  budgetCostTotal: data.globals.budgetCostTotal ?? null,
});

/* ------------------------------------------------------------------ */
/* 实测注入面回报                                                      */
/* ------------------------------------------------------------------ */

// vm context 里的 globalThis 自有属性名，就是脚本「真实看得见」的全部全局。
// 减去裸 vm realm 自带的那批（Array/Object/JSON/... 以及内建 console），
// 余下的即项目注入面——回报给宿主喂 diagnoseAlignment：契约声明与真实注入
// 一旦分叉（例如将来新增沙箱全局却忘了在 definition.ts 登记）立刻显形。
//
// 基准集合在**本 worker 的裸 realm** 现取（而非硬编码名单）：vm 版本升级
// 带来的内建增减不会误判成项目全局。裸 realm 内建的 console 不属于项目
// 注入面（项目不再为它提供桩），随基准集合一并扣除。
const bareRealmGlobals = new Set<string>(
  (
    vm.runInContext("Object.getOwnPropertyNames(globalThis)", vm.createContext({})) as unknown[]
  ).filter((name): name is string => typeof name === "string"),
);
const observedProjectGlobals = (
  vm.runInContext("Object.getOwnPropertyNames(globalThis)", context) as unknown[]
).filter(
  (name): name is string => typeof name === "string" && !bareRealmGlobals.has(name),
);
port.postMessage({ type: "observed-globals", names: observedProjectGlobals });

type SettledCall = { ok: true; value: unknown } | { ok: false; error: SerializedWorkerError };

/** ALS 跟踪异步兄弟的取消归属；只在同步前缀参与重放分组。 */
async function runFanout(thunks: Array<() => unknown>, collect: boolean): Promise<SettledCall[]> {
  const parent = currentFanout.getStore();
  const batch: WorkerFanout = { id: ++fanoutSerial, parent, calls: new Set(), closed: false, cancelled: false };
  port.postMessage({ type: "fanout-open", id: batch.id, parent: parent?.id });
  let first: { error: unknown } | undefined;
  const finishFailure = (error: unknown, payload: SerializedWorkerError) => {
    if (first) return;
    first = { error };
    batch.cancelled = true;
    port.postMessage({ type: "fanout-cancel", id: batch.id, error: payload });
  };
  try {
    const pending = currentFanout.run(batch, () => thunks.map(async (thunk): Promise<SettledCall> => {
      try {
        if (first) throw first.error;
        return { ok: true, value: await thunk() };
      } catch (error) {
        const payload = serializeWorkerFailure(error);
        if (!collect || isRunFatalError(payload) || payload.code === WorkflowErrorCode.FANOUT_CANCELLED) {
          finishFailure(error, payload);
        }
        return { ok: false, error: payload };
      }
    }));
    port.postMessage({ type: "fanout-close", id: batch.id });
    const results = await Promise.all(pending);
    batch.closed = true;
    // 也等待 thunk 已发出但未 await 的宿主调用完成收尾。
    await Promise.allSettled(batch.calls);
    if (first) throw first.error;
    return results;
  } finally {
    batch.closed = true;
    port.postMessage({ type: "fanout-end", id: batch.id });
  }
}

function validateThunks(name: string, thunks: Array<() => unknown>): void {
  if (!Array.isArray(thunks)) throw new TypeError(`${name}() expects an array of functions`);
  if (thunks.some((thunk) => typeof thunk !== "function")) {
    throw new TypeError(`${name}() expects an array of functions, not promises. Wrap each call: () => agent(...)`);
  }
}

async function parallelLocal(thunks: Array<() => unknown>): Promise<unknown[]> {
  validateThunks("parallel", thunks);
  const results = await runFanout(thunks, false);
  return results.map((result) => (result as Extract<SettledCall, { ok: true }>).value);
}

async function parallelSettledLocal(thunks: Array<() => unknown>): Promise<SettledCall[]> {
  validateThunks("parallelSettled", thunks);
  return runFanout(thunks, true);
}

async function pipelineLocal(
  items: unknown[],
  ...stages: Array<(prev: unknown, item: unknown, index: number) => unknown>
): Promise<unknown[]> {
  if (!Array.isArray(items)) throw new TypeError("pipeline() items must be an array");
  if (stages.some((stage) => typeof stage !== "function")) throw new TypeError("pipeline() stages must be functions");
  return parallelLocal(items.map((item, index) => async () => {
    let value = item;
    for (const stage of stages) {
      value = await stage(value, item, index);
      if (currentFanout.getStore()?.cancelled) break;
    }
    return value;
  }));
}

/** retry:带界重试（参数与宿主 retry 一致，thunk/until 均为脚本函数）。 */
async function retryLocal(
  thunk: (attempt: number) => Promise<unknown> | unknown,
  opts: { attempts?: number; until?: (r: unknown) => boolean } = {},
): Promise<unknown> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    last = (await thunk(i)) as unknown;
    const accepted = !opts.until || opts.until(last);
    callVoid("log", [`retry attempt ${i + 1}/${attempts} accepted: ${accepted}`]);
    if (accepted) return last;
  }
  return last;
}

/** gate：thunk + validator 循环（脚本函数留本线程）。 */
async function gateLocal(
  thunk: (feedback: string | undefined, attempt: number) => Promise<unknown> | unknown,
  validator: (r: unknown) => Promise<{ ok: boolean; feedback?: string }> | { ok: boolean; feedback?: string },
  opts: { attempts?: number } = {},
): Promise<{ ok: boolean; value: unknown; attempts: number }> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let feedback: string | undefined;
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    last = (await thunk(feedback, i)) as unknown;
    const verdict = await validator(last);
    const accepted = Boolean(verdict?.ok);
    callVoid("log", [`gate attempt ${i + 1}/${attempts} accepted: ${accepted}`]);
    if (accepted) return { ok: true, value: last, attempts: i + 1 };
    feedback = verdict?.feedback;
  }
  return { ok: false, value: last, attempts };
}

/** loopUntilDry：循环取新项直到连续空轮（或达最大轮数）。 */
async function loopUntilDryLocal(opts: {
  round: (roundIndex: number) => Promise<unknown[]> | unknown[];
  key?: (item: unknown) => string;
  consecutiveEmpty?: number;
  maxRounds?: number;
}): Promise<unknown[]> {
  if (!opts || typeof opts.round !== "function")
    throw new TypeError("loopUntilDry requires { round: (i) => items[] }");
  const key = opts.key ?? ((x: unknown) => JSON.stringify(x));
  const consecutiveEmpty = Math.max(1, opts.consecutiveEmpty ?? 2);
  const maxRounds = opts.maxRounds ?? 50;
  const seen = new Set<string>();
  const all: unknown[] = [];
  let dry = 0;
  for (let r = 0; r < maxRounds && dry < consecutiveEmpty; r++) {
    let items: unknown[];
    try {
      items = ((await opts.round(r)) ?? []) as unknown[];
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "TOKEN_BUDGET_EXHAUSTED" || code === "AGENT_LIMIT_EXCEEDED") break;
      throw error;
    }
    const fresh = (Array.isArray(items) ? items : []).filter((x) => x != null && !seen.has(key(x)));
    if (!fresh.length) {
      dry++;
      continue;
    }
    dry = 0;
    for (const x of fresh) {
      seen.add(key(x));
      all.push(x);
    }
  }
  return all;
}

/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 执行用户脚本                                                        */
/* ------------------------------------------------------------------ */

let result: unknown;
let failure: SerializedWorkerError | undefined;

try {
  result = await new vm.Script(data.wrapped, {
    filename: `${data.metaName || "workflow"}.js`,
  }).runInContext(context, { timeout: 1000 });
} catch (error) {
  failure = serializeWorkerFailure(error);
}

// 完成：回传脚本结果（成功路径）或序列化错误（逃逸失败路径）。
port.postMessage(
  failure
    ? { type: "execute-done", ok: false, error: failure }
    : { type: "execute-done", ok: true, value: result },
);
