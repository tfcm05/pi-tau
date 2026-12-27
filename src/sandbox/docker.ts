/**
 * Docker 底层原语：编排沙箱与工具沙箱共用的客户端调用。
 *
 * 只做「跑一条 docker 命令并等结果」这一类事情，不包含任何编排或策略语义。
 * 上层（`workflow/script/process-sandbox.ts` 与 `sandbox/tool-sandbox.ts`）各自决定何时调用。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { dockerClientEnv } from "./shared.js";

export type SpawnLike = (command: string, args: string[], options: Record<string, unknown>) => ChildProcess;

/** 执行一条 docker 子命令并等待结束，同时带回 stderr 的前 500 字节。spawn 抛错或报 error 时
 * 返回 exitCode 1，超时返回 null。 */
function runDocker(
  spawnFn: SpawnLike,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawnFn("docker", args, { stdio: ["ignore", "ignore", "pipe"], env: dockerClientEnv() });
    } catch (error) {
      done({ code: 1, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (typeof child?.once !== "function") {
      done({ code: 1, stderr: "" });
      return;
    }
    let stderr = "";
    child.stderr?.on?.("data", (c: Buffer) => {
      if (stderr.length < 500) stderr += c.toString("utf8");
    });
    const timer = setTimeout(() => done({ code: null, stderr }), timeoutMs);
    child.once("error", (err) => {
      clearTimeout(timer);
      done({ code: 1, stderr: err.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      done({ code, stderr });
    });
  });
}

/** 同一容器名的清理告警只发一次（一次 exec / 一次 terminate 内会收两轮）。 */
const cleanupWarned = new Set<string>();
function warnCleanup(name: string, reason: string): void {
  if (cleanupWarned.has(name)) return;
  cleanupWarned.add(name);
  if (cleanupWarned.size > 1000) cleanupWarned.clear();
  console.warn(`[sandbox] 容器 ${name} 清理未完成：${reason}；可能残留容器，请用 \`docker ps -a\` 检查并手工 \`docker rm -f ${name}\``);
}

/**
 * 反复 `docker rm -f <name>` 并用 `docker container inspect` 确认，直到容器不存在（短退避，总上限 `capMs`，缺省 10s）。
 * 容器可能正处于 `--rm` 的「Removal In Progress」；调用方保证 `docker create` 已经结束（见 tool-sandbox），
 * 所以这里不会遇到「守护进程随后才建出容器」的竞态。
 * 不抛错，但放弃时（超过上限仍在 / 探测超时 / daemon 连不上）会对该容器名 `console.warn` 一次。
 * inspect 报「No such object/container」才算已清掉；其它非 0（daemon 不可用等）视为未能确认，告警后返回。
 */
export async function dockerEnsureGone(spawnFn: SpawnLike, name: string, capMs = 10_000): Promise<void> {
  const deadline = Date.now() + capMs;
  let delay = 50;
  for (;;) {
    const inspect = await runDocker(spawnFn, ["container", "inspect", name], 3000);
    if (inspect.code === 0) {
      if (Date.now() >= deadline) {
        warnCleanup(name, `${Math.round(capMs / 1000)}s 内仍存在`);
        return;
      }
    } else if (inspect.code === null) {
      warnCleanup(name, "docker inspect 超时");
      return;
    } else {
      // 没有 stderr（测试替身）或明确的 No such → 已不存在；否则是 daemon 连不上等，无法确认。
      if (inspect.stderr && !/no such (?:object|container)/i.test(inspect.stderr)) {
        warnCleanup(name, `docker inspect 失败：${inspect.stderr.trim().slice(0, 200)}`);
      }
      return;
    }
    await runDocker(spawnFn, ["rm", "-f", name], 5000);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 500);
  }
}

/** `docker kill <name>` 然后 `dockerEnsureGone`。 */
export async function dockerKillAndRm(spawnFn: SpawnLike, name: string, capMs = 10_000): Promise<void> {
  await runDocker(spawnFn, ["kill", name], 8000);
  await dockerEnsureGone(spawnFn, name, capMs);
}

export async function dockerImageExistsLocally(image: string, timeoutMs = 5000): Promise<boolean> {
  return await new Promise((resolveProbe) => {
    const child = spawn("docker", ["image", "inspect", image], { stdio: "ignore", env: dockerClientEnv() });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe(false);
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolveProbe(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveProbe(code === 0);
    });
  });
}

export async function probeDockerAvailable(timeoutMs = 2500): Promise<{
  available: boolean;
  detail: string;
}> {
  return await new Promise((resolveProbe) => {
    const child = spawn("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: dockerClientEnv(),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveProbe({ available: false, detail: "docker info timed out" });
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveProbe({ available: false, detail: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolveProbe({ available: true, detail: `docker ${stdout.trim()}` });
      } else {
        resolveProbe({
          available: false,
          detail: (stderr || stdout || `exit ${code}`).trim().slice(0, 240),
        });
      }
    });
  });
}
