/**
 * 编排沙箱 worker / subprocess / container 的真实运行对照；container 用本机 docker。
 * 没有 docker / 镜像 / dist 入口时 container 相关用例自动 skip（worker/subprocess 照跑）。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runWorkflow } from "../../src/workflow/index.js";
import { WorkflowError } from "../../src/workflow/infra/runtime/errors.js";
import {
  assertOrchestratorSandboxMode,
  buildContainerLaunchSpec,
  resolveRepoRootFromModule,
  resolveScriptSubprocessEntry,
} from "../../src/workflow/script/process-sandbox.js";
import { launchContainerSandbox } from "../../src/workflow/script/sandbox-transport.js";

const BASE_IMAGE = process.env.DW_ORCHESTRATOR_DOCKER_IMAGE ?? "node:20-bookworm-slim";
/** 本进程专属镜像别名：并行的其它测试文件也会起 dw-* 容器，靠 Image 列只看自己的。 */
const IMAGE = `dw-live-orch-${process.pid}:img`;
const repoRoot = resolveRepoRootFromModule();
const distEntry = join(repoRoot, "dist", "script-subprocess.js");

function skipReason(): string | undefined {
  if (spawnSync("docker", ["image", "inspect", BASE_IMAGE], { stdio: "ignore", timeout: 8000 }).status === 0) {
    spawnSync("docker", ["tag", BASE_IMAGE, IMAGE], { stdio: "ignore", timeout: 8000 });
  }
  const info = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 8000 });
  if (info.error || info.status !== 0) return "docker unavailable";
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) return `image ${BASE_IMAGE} missing`;
  if (!existsSync(distEntry)) return "dist/script-subprocess.js missing (npm run build)";
  return undefined;
}
const SKIP = skipReason();
if (!SKIP) process.env.DW_ORCHESTRATOR_DOCKER_IMAGE = IMAGE;
process.on("exit", () => {
  spawnSync("docker", ["rmi", IMAGE], { stdio: "ignore" });
});

function dwContainers(): string[] {
  const out = execFileSync("docker", ["ps", "-a", "--format", "{{.Names}} {{.Image}}"], { encoding: "utf8" });
  return out
    .split("\n")
    .filter((l) => l.endsWith(` ${IMAGE}`))
    .map((l) => l.split(" ")[0]!);
}

async function withMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.DW_ORCHESTRATOR_SANDBOX;
  process.env.DW_ORCHESTRATOR_SANDBOX = mode;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.DW_ORCHESTRATOR_SANDBOX;
    else process.env.DW_ORCHESTRATOR_SANDBOX = prev;
  }
}

const SCRIPT = `export const meta = { name: "live_orch", description: "same script in every mode" }
 const spent = budget.spent()
 const outs = await parallel([1, 2, 3].map((n) => () => agent("p" + n, { label: "a" + n })))
 return { outs, spent: typeof spent, sum: [1, 2, 3].reduce((a, b) => a + b, 0) }
`;
const agentImpl = { async run(prompt: string) { return `R:${prompt}`; } };

for (const mode of ["worker", "subprocess", "container"] as const) {
  test(`编排沙箱 live: ${mode} 模式跑同一脚本得到同一结果（含 agent RPC / parallel / budget.spent）`, { skip: mode === "container" ? SKIP : undefined, timeout: 120_000 }, async () => {
    const { result } = await withMode(mode, () =>
      runWorkflow<{ outs: string[]; spent: string; sum: number }>(SCRIPT, { persistLogs: false, agent: agentImpl } as never),
    );
    assert.deepEqual(result.outs, ["R:p1", "R:p2", "R:p3"]);
    assert.equal(result.spent, "number");
    assert.equal(result.sum, 6);
    if (mode === "container") assert.deepEqual(dwContainers(), []);
  });
}

test("编排沙箱 live: 脚本抛错在每种模式下都以 workflow 错误冒出（container 随后无残留）", { skip: SKIP, timeout: 120_000 }, async () => {
  for (const mode of ["worker", "subprocess", "container"]) {
    await assert.rejects(
      withMode(mode, () =>
        runWorkflow(`export const meta = { name: "boom", description: "x" }\n throw new Error("script-boom")`, { persistLogs: false } as never),
      ),
      /script-boom/,
      mode,
    );
  }
  assert.deepEqual(dwContainers(), []);
});

test("编排沙箱 live: 容器隔离旗标（docker inspect）+ terminate 后容器被清掉", { skip: SKIP, timeout: 120_000 }, async () => {
  const hostEntry = fileURLToPath(resolveScriptSubprocessEntry());
  const entry = existsSync(distEntry) ? distEntry : hostEntry;
  const spec = buildContainerLaunchSpec({ hostEntry: entry, hostCwd: repoRoot, repoRoot, image: IMAGE });
  const handle = await launchContainerSandbox(spec);
  try {
    const info = JSON.parse(execFileSync("docker", ["inspect", spec.name], { encoding: "utf8" }))[0];
    const hc = info.HostConfig;
    assert.equal(hc.NetworkMode, "none");
    assert.equal(hc.ReadonlyRootfs, true);
    assert.deepEqual(hc.CapDrop, ["ALL"]);
    assert.ok(hc.SecurityOpt.includes("no-new-privileges"));
    assert.equal(hc.PidsLimit, 512);
    assert.equal(hc.Memory, 2 * 1024 ** 3);
    assert.equal(hc.IpcMode, "none");
    assert.equal(info.Config.User, `${process.getuid!()}:${process.getgid!()}`);
    const binds: string[] = hc.Binds;
    assert.deepEqual(binds, [`${repoRoot}:${repoRoot}:ro`]);
    const envs: string[] = info.Config.Env;
    assert.ok(!envs.some((e) => /KEY|SECRET|TOKEN|PASSWORD|DW_ORCHESTRATOR_SANDBOX/i.test(e)), envs.join(","));
  } finally {
    await handle.terminate();
  }
  assert.deepEqual(dwContainers(), []);
});

test("编排沙箱 live: docker CLI 被 SIGKILL 后无残留容器（stdin EOF 退出 + terminate 按名收尾幂等）", { skip: SKIP, timeout: 120_000 }, async () => {
  const spec = buildContainerLaunchSpec({ hostEntry: distEntry, hostCwd: repoRoot, repoRoot, image: IMAGE });
  const handle = await launchContainerSandbox(spec);
  assert.equal(dwContainers().length, 1);
  // SIGKILL 掉 docker CLI 后 stdin 断开，容器内编排进程随 stdin EOF 自行退出（不依赖 CLI 转发信号）。
  const pids = spawnSync("pgrep", ["-f", `docker start -a -i ${spec.name}`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  assert.ok(pids.length >= 1, "docker CLI process not found");
  for (const pid of pids) process.kill(Number(pid), "SIGKILL");
  for (let i = 0; i < 60 && dwContainers().length > 0; i++) await new Promise((r) => setTimeout(r, 250));
  // 即便不自行退出，terminate 也按名收尾（幂等）。
  await handle.terminate();
  assert.deepEqual(dwContainers(), []);
});

test("编排沙箱 live: launch 后立刻 terminate（串行 6 次 + 并发 10 个）无任何残留容器（含 Created）", { skip: SKIP, timeout: 600_000 }, async () => {
  const mk = () => buildContainerLaunchSpec({ hostEntry: distEntry, hostCwd: repoRoot, repoRoot, image: IMAGE });
  for (let i = 0; i < 6; i++) {
    const h = await launchContainerSandbox(mk());
    await h.terminate();
    assert.deepEqual(dwContainers(), [], `serial #${i}`);
  }
  const hs = await Promise.all(Array.from({ length: 10 }, () => launchContainerSandbox(mk())));
  await Promise.all(hs.map((h) => h.terminate()));
  const deadline = Date.now() + 10_000;
  while (dwContainers().length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(dwContainers(), []);
});

test("编排沙箱 live: 带自定义 ENTRYPOINT 的镜像也能起编排容器（--entrypoint node 覆盖）", { skip: SKIP, timeout: 120_000 }, async () => {
  const derived = `dw-live-orch-ep-${process.pid}:test`;
  const c = execFileSync("docker", ["create", "--entrypoint", "/bin/echo", IMAGE, "x"], { encoding: "utf8" }).trim();
  try {
    execFileSync("docker", ["commit", "--change", 'ENTRYPOINT ["/bin/echo","EP-RAN"]', "--change", 'CMD ["z"]', c, derived], { stdio: "ignore" });
  } finally {
    spawnSync("docker", ["rm", "-f", c], { stdio: "ignore" });
  }
  try {
    const spec = buildContainerLaunchSpec({ hostEntry: distEntry, hostCwd: repoRoot, repoRoot, image: derived });
    const handle = await launchContainerSandbox(spec);
    await handle.terminate();
    const left = execFileSync("docker", ["ps", "-a", "--format", "{{.Names}} {{.Image}}"], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l.endsWith(` ${derived}`));
    assert.deepEqual(left, []);
  } finally {
    spawnSync("docker", ["rmi", "-f", derived], { stdio: "ignore" });
  }
});

test("编排沙箱 live: 缺镜像 → assert 阶段就明确失败（不等 60s 握手超时），无容器残留", { skip: SKIP, timeout: 60_000 }, async () => {
  const t0 = Date.now();
  await assert.rejects(
    assertOrchestratorSandboxMode({ DW_ORCHESTRATOR_SANDBOX: "container", DW_ORCHESTRATOR_DOCKER_IMAGE: "dw-missing-image:0" }),
    (e: unknown) => e instanceof WorkflowError && /not present locally/.test(e.message),
  );
  assert.ok(Date.now() - t0 < 15_000);
  assert.deepEqual(dwContainers(), []);
});

test("编排沙箱 live: 镜像存在但跑不起入口（无 node）→ 握手快速失败，不等 60s", { skip: SKIP, timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-orch-nonode-"));
  try {
    writeFileSync(join(dir, "x"), "x");
    execFileSync("tar", ["-cf", join(dir, "img.tar"), "-C", dir, "x"]);
    execFileSync("sh", ["-c", `docker import ${join(dir, "img.tar")} dw-live-nonode:test`]);
    const spec = buildContainerLaunchSpec({ hostEntry: distEntry, hostCwd: repoRoot, repoRoot, image: "dw-live-nonode:test" });
    const t0 = Date.now();
    await assert.rejects(launchContainerSandbox(spec), (e: unknown) => e instanceof WorkflowError && /failed to become ready/.test(e.message));
    assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0}ms`);
    assert.deepEqual(dwContainers(), []);
  } finally {
    spawnSync("docker", ["rmi", "-f", "dw-live-nonode:test"], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("编排沙箱 live: 缺 docker 时 container 模式 fail-closed，不降级 worker", async () => {
  const savedPath = process.env.PATH;
  const empty = mkdtempSync(join(tmpdir(), "live-orch-nopath-"));
  process.env.PATH = empty;
  try {
    await assert.rejects(
      withMode("container", () => runWorkflow(`export const meta = { name: "x", description: "x" }\n return 1`, { persistLogs: false } as never)),
      /docker unavailable|Refusing silent downgrade/,
    );
  } finally {
    process.env.PATH = savedPath;
    rmSync(empty, { recursive: true, force: true });
  }
});
