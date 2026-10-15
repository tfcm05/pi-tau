/**
 * P2.1 宿主侧沙箱传输：Worker / subprocess(fork) / container(docker+stdio)。
 *
 * SharedArrayBuffer 不能跨进程；subprocess/container 的 sync 走
 * sync-request → sync-result，由子进程写入其本地 SAB。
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
      const parsed = JSON.parse(trimmed) as unknown;
      for (const h of [...messageHandlers]) h(parsed);
    } catch {
      for (const h of [...messageHandlers]) {
        h({ type: "child-error", message: "host failed to parse child stdout line" });
      }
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

async function handshakeAndInit(
  transport: Multiplex,
  initPayload: Omit<ScriptWorkerData, "syncBuffer">,
  timeoutMs: number,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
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
  transport.postMessage({ type: "init", payload: initPayload });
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

export async function launchSubprocessSandbox(
  initPayload: Omit<ScriptWorkerData, "syncBuffer">,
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
  await handshakeAndInit(ipc, initPayload, 15_000);
  return { mode: "subprocess", ...ipc };
}

export async function launchContainerSandbox(
  initPayload: Omit<ScriptWorkerData, "syncBuffer">,
  spec: ContainerLaunchSpec,
): Promise<SandboxHandle> {
  const child = spawn(spec.command, spec.args, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const bridge = attachStdioBridge(child);
  // Surface docker stderr on failure via child-error if handshake times out.
  let stderr = "";
  child.stderr?.on("data", (c: Buffer) => {
    stderr += c.toString("utf8");
  });
  try {
    await handshakeAndInit(bridge, initPayload, 60_000);
  } catch (error) {
    await bridge.terminate();
    const detail = stderr.trim().slice(0, 400);
    throw new WorkflowError(
      `provable dispatch P2.1: container sandbox failed to become ready${detail ? `: ${detail}` : ""}`,
      WorkflowErrorCode.AGENT_EXECUTION_ERROR,
      { recoverable: false, details: error instanceof Error ? error.message : String(error) },
    );
  }
  return { mode: "container", ...bridge };
}
