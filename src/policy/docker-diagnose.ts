/**
 * Docker tool-sandbox 只读诊断（L-M4）。
 * 按 label=dw-tool-sandbox 列容器；零删除。
 */

import { spawn } from "node:child_process";

export const DOCKER_SANDBOX_LABEL_FILTER = "label=dw-tool-sandbox";

export const DOCKER_SANDBOX_PS_FORMAT =
  "table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}";

export type DockerSandboxListResult =
  | { ok: true; output: string; empty: boolean }
  | { ok: false; reason: "docker-unavailable" | "timeout" | "failed"; detail: string };

/**
 * 只读：`docker ps -a --filter label=dw-tool-sandbox …`
 * docker 不可用 / 超时 → ok:false，不抛垮调用方。
 */
export function listDockerSandboxContainers(opts?: {
  timeoutMs?: number;
  spawnFn?: typeof spawn;
}): Promise<DockerSandboxListResult> {
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const spawnFn = opts?.spawnFn ?? spawn;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DockerSandboxListResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnFn(
        "docker",
        ["ps", "-a", "--filter", DOCKER_SANDBOX_LABEL_FILTER, "--format", DOCKER_SANDBOX_PS_FORMAT],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      finish({
        ok: false,
        reason: "docker-unavailable",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: string | Buffer) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish({ ok: false, reason: "timeout", detail: `docker ps exceeded ${timeoutMs}ms` });
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        reason: "docker-unavailable",
        detail: error.message,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      if (code !== 0) {
        finish({
          ok: false,
          reason: "failed",
          detail: (stderr || stdout || `exit ${code}`).trim().slice(0, 500),
        });
        return;
      }
      const output = stdout.replace(/\s+$/, "");
      const lines = output.split("\n").filter((line) => line.trim().length > 0);
      // header-only → empty
      const empty = lines.length <= 1;
      finish({ ok: true, output: output || "(no containers)", empty });
    });
  });
}
