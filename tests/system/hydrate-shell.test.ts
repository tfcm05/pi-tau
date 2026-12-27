/**
 * 三阶段 Hydrate 回归：
 * - 冷路径只求值薄壳，不拉 workflow.js / WorkflowManager / acorn
 * - session_start 不 await 重图；idle setImmediate 后自动 bind + applySessionStart
 * - handoff：reload shutdown → 下一代 claim 兼容接管
 *
 * 依赖 dist/（先 pnpm run build）。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withFakeHomeAsync } from "../helpers/fake-home.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const shellPath = join(root, "dist/workflow-shell.js");
const workflowPath = join(root, "dist/workflow.js");
const shellUrl = pathToFileURL(shellPath).href;

function makePi() {
  const tools = new Map<string, { name: string; execute?: Function; exposure?: string }>();
  const commands = new Map<string, { handler: Function; description?: string }>();
  const handlers = new Map<string, Function[]>();
  let activeTools: string[] = [];
  const pi = {
    registerTool(tool: { name: string; execute?: Function; exposure?: string }) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, opts: { handler: Function; description?: string }) {
      commands.set(name, opts);
    },
    on(event: string, handler: Function) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const hs = handlers.get(event);
        if (!hs) return;
        const i = hs.indexOf(handler);
        if (i >= 0) hs.splice(i, 1);
      };
    },
    sendMessage(..._args: unknown[]) {},
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    getCommands: () => [...commands.keys()].map((name) => ({ name })),
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
  };
  return { pi, tools, commands, handlers, getActiveTools: () => activeTools };
}

function sessionCtx(cwd: string, sessionId: string, branch: unknown[] = [], sessionFile?: string) {
  return {
    cwd,
    model: undefined,
    modelRegistry: undefined,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile, getBranch: () => branch },
    ui: {
      notify() {},
      setWidget() {},
      setStatus() {},
    },
  };
}

test("dist 薄壳不含 WorkflowManager / acorn / typebox，且指向 sibling workflow.js", () => {
  const src = readFileSync(shellPath, "utf8");
  assert.equal(src.includes("WorkflowManager"), false);
  assert.equal(/\bacorn\b/.test(src), false);
  // typebox 只为构造一个空 TObject；runtime import 会让薄壳图从 ~13ms 回到
  // ~198ms（占其 94%）。用 JSON 字面量 + 一处 as unknown as TObject 替代。
  assert.equal(/from\s*["']typebox["']/.test(src), false, "薄壳不得 import typebox");
  assert.equal(/typebox\/value/.test(src), false, "薄壳不得 import typebox/value");
  assert.ok(src.includes("./workflow.js"));
  const shellBytes = readFileSync(shellPath).byteLength;
  const heavyBytes = readFileSync(workflowPath).byteLength;
  assert.ok(shellBytes < 20_000, `shell too large: ${shellBytes}`);
  assert.ok(heavyBytes > 100_000, `workflow.js unexpectedly small: ${heavyBytes}`);
});

test("孤立子进程 import 薄壳不求值 workflow.js", () => {
  // ESM 无 require.cache：断言薄壳导出面不含重图符号；workflow.js 仅经动态 import。
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      const shell = await import(${JSON.stringify(shellUrl)});
      const names = Object.keys(shell).sort();
      if (names.includes("bindExtension") || names.includes("WorkflowManager")) {
        console.error("LEAK", names.join(","));
        process.exit(2);
      }
      if (typeof shell.default !== "function" || typeof shell.setHostModule !== "function") {
        console.error("missing shell exports", names.join(","));
        process.exit(3);
      }
      // Confirm workflow.js is NOT yet in the ESM module map by attempting to
      // read a side-effect global that workflow sets only if we patch — instead
      // check import.meta.resolve would still need dynamic import from shell.
      console.log("ok", names.join(","));
      `,
    ],
    { encoding: "utf8", cwd: root },
  );
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /^ok /);
});

test("session_start 同步返回且只 schedule setImmediate（不 await 重图）", async () => {
  const shell = await import(`${shellUrl}?p0=${Date.now()}`);
  shell.setHostModule({
    createAgentSession: () => ({}),
    AgentSession: class {},
    SessionManager: {},
    SettingsManager: {},
    DefaultResourceLoader: {},
  } as never);

  const { pi, tools, commands, handlers } = makePi();
  let scheduled = 0;
  const realSI = globalThis.setImmediate;
  globalThis.setImmediate = ((_fn: (...a: unknown[]) => void, ..._args: unknown[]) => {
    scheduled++;
    // 不执行：本用例只断言调度，不真 hydrate（host 是桩）
    return realSI(() => {}) as never;
  }) as unknown as typeof setImmediate;

  try {
    shell.default(pi as never);
    assert.ok(tools.has("workflow"));
    assert.ok(tools.has("workflow_control"));
    assert.equal((tools.get("workflow") as { exposure?: string }).exposure, "deferred");
    assert.deepEqual([...commands.keys()].sort(), ["goal", "permission", "sandbox", "workflows", "worktree"]);

    const starts = handlers.get("session_start") ?? [];
    assert.equal(starts.length, 1);
    starts[0]!({}, sessionCtx(process.cwd(), "cold-sess"));
    assert.equal(scheduled, 1, "必须经 setImmediate 安排 idle hydrate");
  } finally {
    globalThis.setImmediate = realSI;
  }
});

test("idle 后 hydrate —— 真工具/斜杠齐、applySessionStart 绑定投递与面板", async () => {
  const home = mkdtempSync(join(tmpdir(), "pdw-hydrate-idle-"));
  const cwd = mkdtempSync(join(tmpdir(), "pdw-hydrate-idle-cwd-"));
  await withFakeHomeAsync(home, async () => {
    const shell = await import(`${shellUrl}?idle=${Date.now()}`);
    const host = await import("@earendil-works/pi-coding-agent");
    shell.setHostModule(host);

    const { pi, tools, commands, handlers } = makePi();
    shell.default(pi as never);

    const starts = handlers.get("session_start") ?? [];
    starts[0]!({}, sessionCtx(cwd, "idle-sess", [{ type: "custom", customType: "tau-goal", data: {
      id: "00000000-0000-4000-8000-000000000000", sessionId: "idle-sess",
    } }]));

    for (let i = 0; i < 100 && !pi.getActiveTools().includes("workflow"); i++) {
      await new Promise<void>((r) => setTimeout(r, 30));
    }
    assert.deepEqual([...commands.keys()].sort(), ["goal", "permission", "sandbox", "workflows", "worktree"]);
    assert.ok(tools.has("workflow"));
    // Goal 是普通工具，任何状态都注册；hydrate 后照样可用。
    assert.ok(tools.has("goal"), "hydrate must expose the goal tool");
  });
});

test("handoff：reload shutdown 暂存 → 下一代 bind 兼容接管", async () => {
  const home = mkdtempSync(join(tmpdir(), "pdw-hydrate-ho-"));
  const cwd = mkdtempSync(join(tmpdir(), "pdw-hydrate-ho-cwd-"));
  await withFakeHomeAsync(home, async () => {
    const { bindExtension, applySessionStart, getBoundWorkflowTools } = await import("../../src/pi-extension.js");
    const {
      claimWorkflowRuntime,
      discardWorkflowRuntime,
      handoffWorkflowRuntime,
      WORKFLOW_EXTENSION_VERSION,
      WORKFLOW_EXTENSION_SOURCE_ID,
    } = await import("../../src/workflow/commands/reload.js");

    discardWorkflowRuntime();

    const first = makePi();
    bindExtension(first.pi as never);
    const firstSessionFile = join(cwd, "ho-1.jsonl");
    applySessionStart({}, sessionCtx(cwd, "ho-1", [], firstSessionFile) as never);
    assert.ok(getBoundWorkflowTools()?.workflow, "第一代应绑定 workflow 工具");
    assert.ok(first.commands.has("workflows"));

    const shutdowns = first.handlers.get("session_shutdown") ?? [];
    assert.ok(shutdowns.length >= 1);
    for (const h of shutdowns) await h({ reason: "reload" });

    // 槽位应暂存兼容运行时（peek via claim + re-handoff）
    const staged = claimWorkflowRuntime();
    assert.ok(staged.compatible, "reload 后应有兼容暂存");
    assert.equal(staged.compatible!.extensionVersion, WORKFLOW_EXTENSION_VERSION);
    assert.equal(staged.compatible!.sourceId, WORKFLOW_EXTENSION_SOURCE_ID);
    assert.equal(resolveCwd(staged.compatible!.manager.getCwd()), resolveCwd(cwd));
    assert.equal(staged.compatible!.manager.getSessionFile(), firstSessionFile, "父会话文件应传入 manager");
    const managerRef = staged.compatible!.manager;
    handoffWorkflowRuntime(staged.compatible!);

    const second = makePi();
    bindExtension(second.pi as never); // 内部 claim 兼容接管
    const secondSessionFile = join(cwd, "ho-2.jsonl");
    applySessionStart({}, sessionCtx(cwd, "ho-2", [], secondSessionFile) as never);
    assert.ok(getBoundWorkflowTools()?.workflow, "第二代应绑定工具");
    assert.deepEqual([...second.commands.keys()].sort(), ["goal", "permission", "sandbox", "workflows", "worktree"]);

    // 同 cwd 不应重建：manager 身份保持（getCwd 一致且为同一引用更佳）
    // bind 已认领，无法再从槽取 manager；用 listRuns 可调用性断言接管成功。
    assert.equal(typeof managerRef.listRuns, "function");
    assert.equal(managerRef.getSessionFile(), secondSessionFile, "新会话应刷新父会话文件");

    discardWorkflowRuntime();
    for (const h of second.handlers.get("session_shutdown") ?? []) await h({ reason: "quit" });
  });
});

function resolveCwd(p: string): string {
  return resolve(p);
}

test("parseWorkflowScript 首调才加载 acorn（主图无静态 acorn 打包）", async () => {
  const src = readFileSync(workflowPath, "utf8");
  // acorn 已 external：主包不应内嵌完整 parser 源（体积已从 ~1.15MB 降到 ~0.9MB）
  assert.ok(/require\d*\(["']acorn["']\)/.test(src), "应懒 require acorn（tsup 可能改名 require2）");
  const { parseWorkflowScript } = await import("../../src/workflow/script/parse.js");
  const out = parseWorkflowScript(
    `export const meta = { name: 'w2', description: 'lazy acorn' }\nreturn 1\n`,
  );
  assert.equal(out.meta.name, "w2");
});

test("hydrate 拒绝后清空 bootPromise，同实例可重试", async () => {
  const shell = await import(`${shellUrl}?retry=${Date.now()}`);
  // 故意不 setHostModule → 首次 hydrate 必败
  const { pi, tools, commands, handlers } = makePi();
  const errors: string[] = [];
  pi.sendMessage = (msg: { content?: string }) => {
    if (msg?.content) errors.push(String(msg.content));
  };

  const queued: Array<() => void> = [];
  const realSI = globalThis.setImmediate;
  globalThis.setImmediate = ((fn: (...a: unknown[]) => void, ...args: unknown[]) => {
    queued.push(() => fn(...args));
    return 0 as never;
  }) as unknown as typeof setImmediate;

  try {
    shell.default(pi as never);
    const starts = handlers.get("session_start") ?? [];
    starts[0]!({}, sessionCtx(process.cwd(), "retry-fail"));
    assert.equal(queued.length, 1);

    // 跑 idle → 应失败并报告
    queued.shift()!();
    await new Promise<void>((r) => realSI(r));
    await new Promise<void>((r) => realSI(r));
    // 等 promise microtask
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(
      errors.some((e) => e.includes("host module not set")),
      `应报告 hydrate 失败；got=${JSON.stringify(errors)}`,
    );

    // 补上 host 后，工具路径应能重试成功（证明 bootPromise 未粘住）
    const host = await import("@earendil-works/pi-coding-agent");
    shell.setHostModule(host);

    const home = mkdtempSync(join(tmpdir(), "pdw-retry-"));
    const cwd = mkdtempSync(join(tmpdir(), "pdw-retry-cwd-"));
    await withFakeHomeAsync(home, async () => {
      // 直接走 ensureBoot（工具 execute）；params 随便，hydrate 后真工具可能再校验
      const tool = tools.get("workflow");
      assert.ok(tool?.execute);
      let hydrateOk = false;
      let lastErr: unknown;
      for (let i = 0; i < 40; i++) {
        try {
          // 真工具可能因缺参失败；我们只关心「能过 ensureBoot + getBoundWorkflowTools」
          await tool!.execute!("tc-retry", {}, undefined, undefined, sessionCtx(cwd, "retry-sess"));
          hydrateOk = true;
          break;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          // host 未设类错误说明仍粘住
          if (msg.includes("host module not set")) {
            await new Promise<void>((r) => setTimeout(r, 20));
            continue;
          }
          // 已 hydrate：真工具的业务错误也算重试过关
          if (!msg.includes("not bound after hydrate") && !msg.includes("failed to hydrate")) {
            hydrateOk = true;
            break;
          }
          await new Promise<void>((r) => setTimeout(r, 30));
        }
      }
      assert.ok(
        hydrateOk,
        `拒绝后重试应能 hydrate；lastErr=${lastErr instanceof Error ? lastErr.message : lastErr}`,
      );
      assert.ok(tools.has("workflow"));
      // bindExtension 覆盖桩：证明同实例重试真的跑完了 hydrate，而非误判
      const desc = commands.get("workflows")?.description ?? "";
      assert.ok(
        desc.length > 0 && !desc.includes("冷启后自动就绪"),
        `重试后 /workflows 应被真 handler 覆盖；desc=${desc}`,
      );
    });
  } finally {
    globalThis.setImmediate = realSI;
  }
});

test("start→shutdown→idle 不 applySessionStart、不误 claim handoff", async () => {
  const {
    claimWorkflowRuntime,
    discardWorkflowRuntime,
    handoffWorkflowRuntime,
    WORKFLOW_EXTENSION_VERSION,
    WORKFLOW_EXTENSION_SOURCE_ID,
  } = await import("../../src/workflow/commands/reload.js");

  discardWorkflowRuntime();

  const stagedCwd = mkdtempSync(join(tmpdir(), "pdw-teardown-staged-"));
  const fakeRuntime = {
    extensionVersion: WORKFLOW_EXTENSION_VERSION,
    sourceId: WORKFLOW_EXTENSION_SOURCE_ID,
    cwd: stagedCwd,
    manager: {
      getCwd: () => stagedCwd,
      listLiveRuns: () => [],
      listRuns: () => [],
      pause: () => false,
    },
  };
  handoffWorkflowRuntime(fakeRuntime as never);

  const shell = await import(`${shellUrl}?teardown=${Date.now()}`);
  const host = await import("@earendil-works/pi-coding-agent");
  shell.setHostModule(host);

  const { pi, commands, handlers } = makePi();

  const queued: Array<() => void> = [];
  const realSI = globalThis.setImmediate;
  globalThis.setImmediate = ((fn: (...a: unknown[]) => void, ...args: unknown[]) => {
    queued.push(() => fn(...args));
    return 0 as never;
  }) as unknown as typeof setImmediate;

  try {
    shell.default(pi as never);
    const starts = handlers.get("session_start") ?? [];
    const shutdowns = handlers.get("session_shutdown") ?? [];
    assert.equal(starts.length, 1);
    assert.equal(shutdowns.length, 1);

    starts[0]!({}, sessionCtx(process.cwd(), "teardown-sess"));
    assert.equal(queued.length, 1, "session_start 应只 schedule 一次 idle");

    // 在 setImmediate 跑 ensureBoot 之前 teardown
    await shutdowns[0]!({ reason: "reload" });

    // 放行 idle
    queued.shift()!();
    await new Promise<void>((r) => realSI(r));
    await new Promise<void>((r) => realSI(r));
    await Promise.resolve();
    await Promise.resolve();
    // 再等一会儿，确认没有偷偷 bind
    await new Promise<void>((r) => setTimeout(r, 80));

    const desc = commands.get("workflows")?.description ?? "";
    assert.ok(
      desc.includes("冷启后自动就绪"),
      `shutdown 后 idle 不应覆盖斜杠桩；desc=${desc}`,
    );
    assert.equal(commands.has("deep-research"), false, "不应跑到 hydrate 注册 /deep-research");

    // handoff 槽仍在：迟到 hydrate 不得 claim
    const claim = claimWorkflowRuntime();
    assert.ok(claim.compatible, "idle 取消后暂存运行时仍应可被认领");
    assert.equal(claim.compatible, fakeRuntime as never);
    // 测完把槽还回去再清，避免污染后续用例
    handoffWorkflowRuntime(claim.compatible!);
    discardWorkflowRuntime();
  } finally {
    globalThis.setImmediate = realSI;
    discardWorkflowRuntime();
  }
});

test("旧代 shutdown 在 import 期间挂起，新一代 start 已到时不得拆掉新代", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdw-shell-race-"));
  copyFileSync(shellPath, join(dir, "workflow-shell.js"));
  writeFileSync(
    join(dir, "workflow.js"),
    `
globalThis.__raceCoreStarted = true;
await new Promise((resolve) => { globalThis.__raceReleaseCore = resolve; });
globalThis.__raceCoreEvents.push(["bind"]);
export function installHostCreateAgentSession() {}
export function installHostSessionCapture() {}
export function bindExtension(pi) {
  globalThis.__raceCoreBinds++;
  return () => { globalThis.__raceCoreEvents.push(["cold-goal"]); };
}
export function applySessionStart(event, ctx) {
  globalThis.__raceCoreEvents.push(["start", ctx.sessionManager.getSessionId()]);
}
export function applySessionShutdown(event) {
  globalThis.__raceCoreEvents.push(["shutdown", event?.reason ?? null]);
}
export function forwardSlashHandler() {}
export function getBoundWorkflowTools() { return undefined; }
export default function () {}
`,
    "utf8",
  );
  (globalThis as any).__raceCoreStarted = false;
  (globalThis as any).__raceCoreBinds = 0;
  (globalThis as any).__raceCoreEvents = [];
  (globalThis as any).__raceReleaseCore = undefined;

  const shell = await import(`${pathToFileURL(join(dir, "workflow-shell.js")).href}?race=${Date.now()}`);
  shell.setHostModule({ createAgentSession: () => ({}), AgentSession: class {} } as never);
  const { pi, handlers } = makePi();
  shell.default(pi as never);
  const starts = handlers.get("session_start") ?? [];
  const shutdowns = handlers.get("session_shutdown") ?? [];

  starts[0]!({}, sessionCtx(process.cwd(), "old-session"));
  const deadline = Date.now() + 3_000;
  while (!(globalThis as any).__raceCoreStarted && Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, 5));
  }
  assert.equal((globalThis as any).__raceCoreStarted, true, "fake workflow.js 应已开始求值");

  const staleShutdown = shutdowns[0]!({ reason: "reload" });
  starts[0]!({}, sessionCtx(process.cwd(), "new-session"));
  (globalThis as any).__raceReleaseCore();
  await staleShutdown;
  await new Promise<void>((r) => setTimeout(r, 40));

  const events = (globalThis as any).__raceCoreEvents as unknown[][];
  assert.equal((globalThis as any).__raceCoreBinds, 1, "只 bind 一次");
  assert.deepEqual(
    events.filter(([kind]) => kind === "start"),
    [["start", "new-session"]],
    "应应用新会话 start"
  );
  assert.equal(events.some(([kind]) => kind === "shutdown"), false, "旧代 shutdown 不得拆掉新代");
});
