/**
 * P2.1 宿主侧沙箱传输：Worker / subprocess(fork) / container(docker+stdio)。
 *
 * SharedArrayBuffer 不能跨进程；subprocess/container 的 sync 走
 * sync-request → sync-result，由子进程写入其本地 SAB。
 * 启动顺序：hello→ready 返回句柄 → 宿主挂业务 onMessage → 再发 init。
 * container stdio：协议在 stdout（NDJSON），非协议行丢到宿主 stderr。
 */
import { fork, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { buildScriptWorkerOptions } from "./sandbox-limits.js";
import type { ScriptWorkerData } from "./script-worker.js";
import type { ContainerLaunchSpec, OrchestratorSandboxMode } from "./process-sandbox.js";
import {
  buildOrchestratorChildEnv,
  dockerClientEnv,
  dockerKillAndRm,
  resolveScriptSubprocessEntry,
} from "./process-sandbox.js";

export type SandboxOutboundMessage =
  | { type: "hello" }
  | { type: "init"; payload: Omit<ScriptWorkerData, "syncBuffer"> }
  | { type: "call-result"; id: number; ok: boolean; value?: unknown; error?: unknown }
  | { type: "sync-result"; id: number; value: number };

export type SandboxHandle = {
  mode: OrchestratorSandboxMode;
  /** worker 模式持有 SAB，供宿主直接应答 sync-request。 */
  syncBuffer?: SharedArrayBuffer;
  postMessage(message: SandboxOutboundMessage | Record<string, unknown>): void;
  onMessage(handler: (message: unknown) => void): void;
  onError(handler: (error: Error) => void): void;
  onExit(handler: (code: number | null) => void): void;
  terminate(): Promise<void>;
};

type Multiplex = {
  postMessage: SandboxHandle["postMessage"];
  onMessage: SandboxHandle["onMessage"];
  onError: SandboxHandle["onError"];
  onExit: SandboxHandle["onExit"];
  terminate: SandboxHandle["terminate"];
};

function attachForkIpc(child: ChildProcess): Multiplex {
  const messageHandlers: Array<(m: unknown) => void> = [];
  child.on("message", (message) => {
    for (const h of [...messageHandlers]) h(message);
  });
  return {
    postMessage: (message) => {
      if (!child.connected) {
        throw new WorkflowError(
          "provable dispatch P2.1: subprocess IPC channel closed",
          WorkflowErrorCode.AGENT_EXECUTION_ERROR,
          { recoverable: false },
        );
      }
      child.send(message as object);
    },
    onMessage: (handler) => {
      messageHandlers.push(handler);
    },
    onError: (handler) => {
      child.on("error", handler);
    },
    onExit: (handler) => {
      child.on("exit", (code) => handler(code));
    },
    terminate: async () => {
      if (!child.killed) child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

/** NDJSON 协议消息 type；非此类写 stderr，不升格为 child-error（防 console 混流）。 */
const STDIO_PROTOCOL_TYPES = new Set([
  "ready",
  "hello",
  "call",
  "fanout-close",
  "sync-request",
  "execute-done",
  "observed-globals",
  "child-error",
  "call-result",
  "sync-result",
  "init",
]);

function attachStdioBridge(child: ChildProcess): Multiplex {
  const messageHandlers: Array<(m: unknown) => void> = [];
  if (!child.stdout || !child.stdin) {
    throw new WorkflowError(
      "provable dispatch P2.1: container child missing stdio pipes",
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  }
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as { type?: unknown };
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.type !== "string" ||
        !STDIO_PROTOCOL_TYPES.has(parsed.type)
      ) {
        process.stderr.write(`[sandbox-stdio] non-protocol stdout: ${trimmed.slice(0, 200)}\n`);
        return;
      }
      for (const h of [...messageHandlers]) h(parsed);
    } catch {
      // 非 JSON：当作日志噪音（stderr 分流失败时的兜底），不杀子进程。
      process.stderr.write(`[sandbox-stdio] non-json stdout: ${trimmed.slice(0, 200)}\n`);
    }
  });
  return {
    postMessage: (message) => {
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    },
    onMessage: (handler) => {
      messageHandlers.push(handler);
    },
    onError: (handler) => {
      child.on("error", handler);
    },
    onExit: (handler) => {
      child.on("exit", (code) => handler(code));
    },
    terminate: async () => {
      rl.close();
      if (!child.killed) child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };
}

/**
 * 只做 hello→ready。不在此处发 init：业务 onMessage 须先挂上，再由调用方发 init，
 * 否则早期 call/execute-done/sync-request 会被 handshake handler 丢弃。
 */
async function handshakeReady(
  transport: Multiplex,
  timeoutMs: number,
  /** 子进程在 ready 前就退出/起不来时立即失败（不等满超时）。 */
  earlyFail?: (fail: (error: Error) => void) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    earlyFail?.((error) => {
      clearTimeout(timer);
      reject(error);
    });
    const timer = setTimeout(() => {
      reject(
        new WorkflowError(
          "provable dispatch P2.1: sandbox child did not send ready in time",
          WorkflowErrorCode.AGENT_EXECUTION_ERROR,
          { recoverable: false },
        ),
      );
    }, timeoutMs);
    transport.onMessage((message) => {
      const msg = message as { type?: string };
      if (msg?.type === "ready") {
        clearTimeout(timer);
        resolve();
      }
    });
    transport.postMessage({ type: "hello" });
  });
}

export async function launchWorkerSandbox(data: ScriptWorkerData): Promise<SandboxHandle> {
  const worker = new Worker(
    new URL("./script-worker.js", import.meta.url),
    buildScriptWorkerOptions(data),
  );
  return {
    mode: "worker",
    syncBuffer: data.syncBuffer,
    postMessage: (message) => worker.postMessage(message),
    onMessage: (handler) => {
      worker.on("message", handler);
    },
    onError: (handler) => {
      worker.on("error", handler);
    },
    onExit: (handler) => {
      worker.on("exit", (code) => handler(code));
    },
    terminate: async () => {
      await worker.terminate().catch(() => {});
    },
  };
}

/**
 * fork 子进程并完成 hello→ready。调用方须先 `onMessage` 再 `postMessage({type:"init",...})`。
 */
export async function launchSubprocessSandbox(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SandboxHandle> {
  const jsEntry = fileURLToPath(resolveScriptSubprocessEntry());
  const tsEntry = jsEntry.replace(/\.js$/, ".ts");
  const entry = existsSync(jsEntry) ? jsEntry : tsEntry;
  if (!existsSync(entry)) {
    throw new WorkflowError(
      `provable dispatch P2.1: subprocess entry missing (${jsEntry})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  const child = fork(entry, [], {
    env: buildOrchestratorChildEnv(env),
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    execArgv: process.execArgv,
  });
  const ipc = attachForkIpc(child);
  await handshakeReady(ipc, 15_000);
  return { mode: "subprocess", ...ipc };
}

/**
 * docker 子进程 + NDJSON bridge，完成 hello→ready。
 * 调用方须先 `onMessage` 再发 init（与 subprocess 同序）。
 */
export async function launchContainerSandbox(spec: ContainerLaunchSpec): Promise<SandboxHandle> {
  // create → start -a 两步：create 一旦发出就等它结束，不留「CLI 被杀、守护进程随后才建出容器」的孤儿；
  // create 失败（缺镜像等）直接带 stderr 报错，不等握手超时。
  const reap = () => dockerKillAndRm(spawn as never, spec.name);
  await new Promise<void>((resolveCreate, rejectCreate) => {
    const creator = spawn(spec.command, ["create", ...spec.args.slice(1)], {
      env: dockerClientEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let createErr = "";
    creator.stderr?.on("data", (c: Buffer) => {
      if (createErr.length < 2000) createErr += c.toString("utf8");
    });
    const timer = setTimeout(() => {
      creator.kill("SIGKILL");
      rejectCreate(new Error("docker create timed out after 120s"));
    }, 120_000);
    creator.once("error", (err) => {
      clearTimeout(timer);
      rejectCreate(err);
    });
    creator.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveCreate();
      else rejectCreate(new Error(`docker create failed (exit ${code}): ${createErr.trim().slice(0, 400)}`));
    });
  }).catch(async (error: unknown) => {
    await reap();
    throw new WorkflowError(
      `provable dispatch P2.1: container sandbox failed to become ready: ${error instanceof Error ? error.message : String(error)}`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false },
    );
  });

  const child = spawn(spec.command, ["start", "-a", "-i", spec.name], {
    env: dockerClientEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const bridge = attachStdioBridge(child);
  // Surface docker stderr on failure if handshake times out.
  let stderr = "";
  child.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });
  try {
    await handshakeReady(bridge, 60_000, (fail) => {
      child.once("error", (err) => fail(err));
      child.once("exit", (code, sig) =>
        fail(new Error(`docker exited before ready (code=${code ?? "null"} signal=${sig ?? "none"})`)),
      );
    });
  } catch (error) {
    await bridge.terminate();
    await reap();
    const detail = stderr.trim().slice(0, 400);
    throw new WorkflowError(
      `provable dispatch P2.1: container sandbox failed to become ready${detail ? `: ${detail}` : ""}`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false, details: error instanceof Error ? error.message : String(error) },
    );
  }
  return {
    mode: "container",
    ...bridge,
    terminate: async () => {
      await bridge.terminate();
      await reap();
    },
  };
}
