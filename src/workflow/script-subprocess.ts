/**
 * P2.1 编排沙箱子进程入口。
 *
 * 由宿主 `child_process.fork`（或容器内同等启动）拉起。子进程内再开
 * `worker_threads` Worker 跑 `script-worker.ts`：SharedArrayBuffer 同步预算
 * 只存在于**本进程**（子进程 main ↔ Worker），跨进程无法共享 SAB。
 *
 * 宿主 ↔ 子进程：IPC（fork）或 NDJSON stdio（`DW_SANDBOX_TRANSPORT=stdio`，
 * 供 docker 使用）。stdio 模式下协议只写 stdout，日志/`console` 走 stderr；
 * Worker 的 stdout 丢弃，避免与 NDJSON 混流。`sync-request` 转发宿主，宿主回
 * `sync-result` 后本进程写入本地 SAB 并 Atomics.notify。
 */
import { Worker } from "node:worker_threads";
import { createInterface } from "node:readline";
import { buildScriptWorkerOptions, SCRIPT_WORKER_RESOURCE_LIMITS } from "./sandbox-limits.js";
import {
  encodeSyncValue,
  SYNC_CHANNEL_BYTES,
  SYNC_STATE_RESPONSE,
  syncHeader,
  syncPayload,
} from "./sync-protocol.js";
import type { ScriptWorkerData } from "./script-worker.js";

type InitPayload = Omit<ScriptWorkerData, "syncBuffer">;

type HostToChild =
  | { type: "init"; payload: InitPayload }
  | { type: "call-result"; id: number; ok: boolean; value?: unknown; error?: unknown }
  | { type: "sync-result"; id: number; value: number };

type ChildToHost =
  | { type: "ready" }
  | { type: "call"; id: number; fn: string; args: unknown[]; fanout?: number }
  | { type: "fanout-close"; id: number }
  | { type: "sync-request"; id: number; fn: "spent" | "remaining" | "spentCost" | "remainingCost" }
  | { type: "execute-done"; ok: boolean; value?: unknown; error?: unknown }
  | { type: "observed-globals"; names: readonly string[] }
  | { type: "child-error"; message: string };

const useStdio = process.env.DW_SANDBOX_TRANSPORT === "stdio";

// stdio 传输：协议独占 stdout；把 console 指到 stderr，避免脚本 console.log 污染 NDJSON。
if (useStdio) {
  const writeErr = (...args: unknown[]) => {
    process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")}\n`);
  };
  console.log = writeErr;
  console.info = writeErr;
  console.warn = writeErr;
  console.error = writeErr;
  console.debug = writeErr;
}


function sendToHost(message: ChildToHost): void {
  if (useStdio) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
    return;
  }
  if (typeof process.send !== "function") {
    throw new Error("script-subprocess: no IPC channel (fork required) and not in stdio mode");
  }
  process.send(message);
}

let worker: Worker | undefined;
const pendingSync = new Map<number, (value: number) => void>();

function answerLocalSync(id: number, value: number): void {
  const resolve = pendingSync.get(id);
  if (!resolve) return;
  pendingSync.delete(id);
  resolve(value);
}

function startWorker(payload: InitPayload): void {
  if (worker) {
    sendToHost({ type: "child-error", message: "init received twice" });
    return;
  }
  const syncBuffer = new SharedArrayBuffer(SYNC_CHANNEL_BYTES);
  const view = syncHeader(syncBuffer);
  const payloadBytes = syncPayload(syncBuffer);

  worker = new Worker(
    new URL("./script-worker.js", import.meta.url),
    buildScriptWorkerOptions(
      {
        ...payload,
        syncBuffer,
      } satisfies ScriptWorkerData,
      SCRIPT_WORKER_RESOURCE_LIMITS,
      { isolateStdout: useStdio },
    ),
  );
  // stdio：丢弃 Worker stdout，协议只由本进程 sendToHost 写 stdout。
  if (useStdio) {
    worker.stdout?.resume();
  }

  worker.on("message", (message: unknown) => {
    const syncFns = new Set(["spent", "remaining", "spentCost", "remainingCost"]);
    const msg = message as { type?: string; id?: number; fn?: string };
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "sync-request" && typeof msg.id === "number" && typeof msg.fn === "string" && syncFns.has(msg.fn)) {
      const id = msg.id;
      const fn = msg.fn as "spent" | "remaining" | "spentCost" | "remainingCost";
      pendingSync.set(id, (value) => {
        const bytes = Buffer.from(encodeSyncValue(value), "utf-8");
        view[2] = bytes.byteLength <= payloadBytes.byteLength ? bytes.byteLength : 0;
        payloadBytes.set(bytes.subarray(0, view[2]), 0);
        Atomics.store(view, 1, SYNC_STATE_RESPONSE);
        Atomics.notify(view, 1);
      });
      sendToHost({ type: "sync-request", id, fn });
      return;
    }

    sendToHost(message as ChildToHost);
  });

  worker.on("error", (error) => {
    sendToHost({ type: "child-error", message: error instanceof Error ? error.message : String(error) });
  });

  worker.on("exit", (code) => {
    if (code !== 0) {
      sendToHost({ type: "child-error", message: `sandbox worker exited with code ${code}` });
    }
  });
}

function handleHostMessage(message: unknown): void {
  const msg = message as HostToChild;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "init") {
    try {
      startWorker(msg.payload);
    } catch (error) {
      sendToHost({
        type: "child-error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (msg.type === "sync-result") {
    answerLocalSync(msg.id, typeof msg.value === "number" ? msg.value : 0);
    return;
  }

  if (msg.type === "call-result") {
    worker?.postMessage(msg);
    return;
  }
}

function onHostLineOrMessage(raw: unknown): void {
  handleHostMessage(raw);
  const msg = raw as { type?: string };
  if (msg?.type === "hello") {
    sendToHost({ type: "ready" });
  }
}

if (useStdio) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      onHostLineOrMessage(JSON.parse(trimmed));
    } catch (error) {
      sendToHost({
        type: "child-error",
        message: `stdio JSON parse failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  });
} else {
  if (typeof process.send !== "function") {
    throw new Error("script-subprocess must be started via child_process.fork (or DW_SANDBOX_TRANSPORT=stdio)");
  }
  process.on("message", onHostLineOrMessage);
}
