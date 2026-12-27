/**
 * Docker tool-sandbox 诊断 + 可选确认清理。
 * 列表默认只读；prune 须调用方 confirmed:true（fail-closed）。
 */

import { spawn } from "node:child_process";

export const DOCKER_SANDBOX_LABEL_FILTER = "label=dw-tool-sandbox";

export const DOCKER_SANDBOX_PS_FORMAT =
  "table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Labels}}";

export type DockerSandboxListResult =
  | { ok: true; output: string; empty: boolean }
  | { ok: false; reason: "docker-unavailable" | "timeout" | "failed"; detail: string };

/**
 * 只读列举，命令形如 `docker ps -a --filter label=dw-tool-sandbox`。docker 不可用或超时的时候
 * 返回 ok:false，不向调用方抛出异常。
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
      // 只有表头时视为空结果。
      const empty = lines.length <= 1;
      finish({ ok: true, output: output || "(no containers)", empty });
    });
  });
}


export type DockerSandboxPruneResult =
  | { ok: true; removed: string[]; skipped: string[]; detail?: string }
  | { ok: false; reason: "docker-unavailable" | "timeout" | "failed" | "not-confirmed"; detail: string };

/**
 * 删除带 label=dw-tool-sandbox 的容器。
 * 调用方必须先 confirm，本函数不弹出 UI。始终先按 label 列举容器，`names` 只用于取交集，
 * 不认识的名称直接跳过，绝不执行 `rm -f`。
 */
export function pruneDockerSandboxContainers(opts: {
  /** 已获人类确认 */
  confirmed: boolean;
  /**
   * 限定容器名（须已带 sandbox label）。
   * - 省略 / `undefined`：当前 label 下全部（slash 确认后走此路径）
   * - 显式 `[]` 或仅 falsy：no-op，不删任何容器（fail-closed）
   */
  names?: string[];
  timeoutMs?: number;
  spawnFn?: typeof spawn;
}): Promise<DockerSandboxPruneResult> {
  if (!opts.confirmed) {
    return Promise.resolve({
      ok: false,
      reason: "not-confirmed",
      detail: "prune requires confirmed:true (fail-closed)",
    });
  }
  // 显式空名单：no-op，不访问 docker（与省略 names=删全部 labeled 区分）
  if (opts.names !== undefined && opts.names.filter(Boolean).length === 0) {
    return Promise.resolve({
      ok: true,
      removed: [],
      skipped: [],
      detail: "names is empty; nothing to prune",
    });
  }
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const spawnFn = opts.spawnFn ?? spawn;

  const run = (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (code: number, stdout: string, stderr: string) => {
        if (settled) return;
        settled = true;
        resolve({ code, stdout, stderr });
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawnFn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        finish(127, "", error instanceof Error ? error.message : String(error));
        return;
      }
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding?.("utf8");
      child.stderr?.setEncoding?.("utf8");
      child.stdout?.on("data", (c: string | Buffer) => {
        stdout += typeof c === "string" ? c : c.toString("utf8");
      });
      child.stderr?.on("data", (c: string | Buffer) => {
        stderr += typeof c === "string" ? c : c.toString("utf8");
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        finish(124, stdout, stderr || `docker ${args[0]} exceeded ${timeoutMs}ms`);
      }, timeoutMs);
      child.on("error", (error) => {
        clearTimeout(timer);
        finish(127, stdout, error.message);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        finish(code ?? 1, stdout, stderr);
      });
    });

  return (async () => {
    // 始终先按 label 列名；names 仅作交集过滤，绝不 rm 无 label 的外来容器。
    const listed = await run([
      "ps",
      "-a",
      "--filter",
      DOCKER_SANDBOX_LABEL_FILTER,
      "--format",
      "{{.Names}}",
    ]);
    if (listed.code === 127) {
      return { ok: false, reason: "docker-unavailable", detail: listed.stderr || listed.stdout };
    }
    if (listed.code === 124) {
      return { ok: false, reason: "timeout", detail: listed.stderr || listed.stdout };
    }
    if (listed.code !== 0) {
      return {
        ok: false,
        reason: "failed",
        detail: (listed.stderr || listed.stdout || `exit ${listed.code}`).trim().slice(0, 500),
      };
    }
    const labeled = new Set(
      listed.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    );
    const namesProvided = opts.names !== undefined;
    const requested = (opts.names ?? []).filter(Boolean);
    const removed: string[] = [];
    const skipped: string[] = [];
    let targets: string[];
    if (!namesProvided) {
      targets = [...labeled];
    } else {
      targets = [];
      const seen = new Set<string>();
      for (const name of requested) {
        if (!labeled.has(name)) {
          skipped.push(`${name}: not labeled ${DOCKER_SANDBOX_LABEL_FILTER} (refused)`);
          continue;
        }
        if (seen.has(name)) continue; // 重复 labeled 名只 rm 一次
        seen.add(name);
        targets.push(name);
      }
    }
    if (!targets.length) {
      return {
        ok: true,
        removed: [],
        skipped,
        detail: skipped.length ? "no labeled targets among requested names" : "no matching containers",
      };
    }
    for (const name of targets) {
      const r = await run(["rm", "-f", name]);
      if (r.code === 0) removed.push(name);
      else skipped.push(`${name}: ${(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 120)}`);
    }
    return { ok: true, removed, skipped };
  })();
}
