import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  confineReadOnlyToolDefinitions,
  createMainSessionSandboxTools,
  createSandboxPolicyStore,
  createToolSandboxContext,
  registerMainSessionSandbox,
  registerSandboxCommand,
} from "../../../src/sandbox/index.js";
import { runWorkflow } from "../../../src/workflow/index.js";

function withTempProject(run: (project: string, home: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "ptau-main-sandbox-home-"));
    const project = mkdtempSync(join(tmpdir(), "ptau-main-sandbox-proj-"));
    const saved = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = home;
    try {
      await run(project, home);
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = saved;
      rmSync(home, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    }
  };
}

function fakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const handlers: Array<(event: any, ctx: any) => unknown> = [];
  const pi = {
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: any) {
      commands.set(name, command);
    },
    appendEntry(type: string, data: unknown) {
      entries.push({ type, data });
    },
    sendMessage() {},
    on(event: string, handler: any) {
      if (event === "tool_call") handlers.push(handler);
      return () => {};
    },
    getSettings: () => ({ images: { autoResize: false } }),
    getAllTools: () => [...tools.values()].map((tool) => ({ name: tool.name, annotations: tool.annotations })),
  };
  return { pi: pi as unknown as ExtensionAPI, raw: pi, tools, commands, entries, handlers };
}

const ctxFor = (cwd: string) => ({ cwd }) as any;

test("主会话沙箱：off 走本地工具，会话策略改为 subprocess 后按策略限根", withTempProject(async (project, home) => {
  const outside = join(home, "outside.txt");
  writeFileSync(outside, "secret", "utf8");
  const inside = join(project, "inside.txt");
  writeFileSync(inside, "hello", "utf8");
  writeFileSync(join(project, ".env"), "SECRET_TOKEN=from-dotenv\n", "utf8");
  writeFileSync(join(project, "notes.txt"), "SECRET_TOKEN=visible\n", "utf8");

  const policy = createSandboxPolicyStore();
  const { pi } = fakePi();
  const tools = createMainSessionSandboxTools(pi, {
    getCwd: () => project,
    getSandboxPolicy: policy.get,
  });
  const read = tools.find((tool) => tool.name === "read")!;
  const ls = tools.find((tool) => tool.name === "ls")!;
  const grep = tools.find((tool) => tool.name === "grep")!;
  const find = tools.find((tool) => tool.name === "find")!;
  assert.ok(ls && grep && find, "主会话沙箱工具面应包含只读检索工具");
  const ctx = ctxFor(project);

  const off = await read.execute("r1", { path: inside } as any, undefined, undefined, ctx as any);
  assert.match((off.content[0] as any).text, /hello/);
  const offOutside = await read.execute("r2", { path: outside } as any, undefined, undefined, ctx as any);
  assert.match((offOutside.content[0] as any).text, /secret/, "off 时不受沙箱根约束");
  const offLs = await ls.execute("l1", { path: home } as any, undefined, undefined, ctx as any);
  assert.match((offLs.content[0] as any).text, /outside\.txt/, "off 时 ls 不受沙箱根约束");

  policy.set({ mode: "subprocess" });
  const sandboxed = await read.execute("r3", { path: inside } as any, undefined, undefined, ctx as any);
  assert.match((sandboxed.content[0] as any).text, /hello/);
  await assert.rejects(
    () => read.execute("r4", { path: outside } as any, undefined, undefined, ctx as any),
    /outside readRoot|sandbox:/,
    "subprocess 时拒绝读根外文件",
  );
  const sandboxedLs = await ls.execute("l2", { path: project } as any, undefined, undefined, ctx as any);
  assert.match((sandboxedLs.content[0] as any).text, /inside\.txt/);
  for (const [name, tool, params] of [
    ["ls", ls, { path: home }],
    ["grep", grep, { pattern: "secret", path: home }],
    ["find", find, { pattern: "*", path: home }],
  ] as const) {
    await assert.rejects(
      () => tool.execute(name, params as any, undefined, undefined, ctx as any),
      /outside readRoot|sandbox:/,
      `subprocess 时 ${name} 拒绝读根外路径`,
    );
  }
  const filtered = await grep.execute(
    "g1",
    { pattern: "SECRET_TOKEN", path: project } as any,
    undefined,
    undefined,
    ctx as any,
  );
  const filteredText = (filtered.content[0] as any).text as string;
  assert.match(filteredText, /notes\.txt.*visible/);
  assert.doesNotMatch(filteredText, /from-dotenv|\.env/, "grep 不得从 .env 读出敏感内容");
  writeFileSync(join(project, ".env"), "ONLY_DOTENV=leak\n", "utf8");
  const hidden = await grep.execute(
    "g2",
    { pattern: "ONLY_DOTENV", path: project } as any,
    undefined,
    undefined,
    ctx as any,
  );
  const hiddenText = (hidden.content[0] as any).text as string;
  assert.doesNotMatch(hiddenText, /ONLY_DOTENV|leak/, "只有敏感文件命中时不返回原文");
  assert.match(hiddenText, /No matches found/);
}));

test("只读检索包装器过滤 grep 输出中的敏感路径", withTempProject(async (project) => {
  const ctx = createToolSandboxContext({
    mode: "subprocess",
    boundary: { cwd: project, readRoot: [project], writeRoot: [project] },
  });
  const wrapped = confineReadOnlyToolDefinitions(
    [{
      name: "grep",
      async execute(_toolCallId: string, _params: unknown, _signal: unknown, _onUpdate: unknown, _ctx: unknown) {
        return { content: [{ type: "text", text: ".env:1: LEAK=1\nnotes.txt:2: SAFE=2" }] };
      },
    }],
    ctx,
    project,
  );
  const result = await wrapped[0]!.execute(
    "g",
    { pattern: "x", path: project },
    undefined,
    undefined,
    ctxFor(project),
  );
  const text = (result.content[0] as any).text as string;
  assert.match(text, /SAFE=2/);
  assert.doesNotMatch(text, /LEAK|\.env/);
}));

test("主会话沙箱：策略 bash deny 拒绝调用；net deny 阻止标注联网工具", withTempProject(async (project) => {
  const policy = createSandboxPolicyStore({ mode: "subprocess", bash: "deny", net: "deny" });
  const { pi, raw, tools, handlers } = fakePi();
  raw.registerTool({ name: "web_fetch", annotations: { openWorldHint: true } });
  registerMainSessionSandbox(pi, { getCwd: () => project, getSandboxPolicy: policy.get });
  const bash = tools.get("bash")!;
  await assert.rejects(
    () => bash.execute("b1", { command: "echo hi" }, undefined, undefined, ctxFor(project) as any),
    /bash is disabled/,
  );
  const powerShellGate = handlers[0]!(
    { toolName: "powershell", input: { command: "Get-ChildItem" } },
    ctxFor(project),
  );
  assert.equal((powerShellGate as any)?.block, true, "沙箱启用时 powershell fail-closed");
  assert.match((powerShellGate as any).reason, /powershell/);
  const gate = handlers[0]!(
    { toolName: "web_fetch", input: { url: "https://example.com" } },
    ctxFor(project),
  );
  assert.equal((gate as any)?.block, true);
  assert.match((gate as any).reason, /net: deny/);
}));

test("/sandbox 只在当前会话内存切换 off ↔ subprocess（不写设置文件，不注册 /sanbox）", withTempProject(async (project) => {
  const { pi, commands, entries } = fakePi();
  const policy = createSandboxPolicyStore();
  registerSandboxCommand(pi, { policy });
  assert.ok(commands.has("sandbox"));
  assert.equal(commands.has("sanbox"), false, "不保留拼写兼容命令");

  const ctx = { ui: { notify() {} } } as any;
  await commands.get("sandbox")!.handler("", ctx);
  assert.equal(policy.get().mode, "subprocess");
  assert.match(JSON.stringify(entries.at(-1)?.data ?? {}), /off → subprocess/);
  assert.match(JSON.stringify(entries.at(-1)?.data ?? {}), /仅当前会话/);

  await commands.get("sandbox")!.handler("", ctx);
  assert.equal(policy.get().mode, "off");

  await commands.get("sandbox")!.handler("container", ctx);
  assert.equal(policy.get().mode, "container");

  await commands.get("sandbox")!.handler("status", ctx);
  assert.match(JSON.stringify(entries.at(-1)?.data ?? {}), /mode=container/);

  assert.equal(existsSync(join(project, ".pi")), false, "不创建任何沙箱设置文件");
}));

test("/sandbox key=value 修改其余策略字段；非法键值不改变状态", withTempProject(async (project) => {
  const { pi, commands, entries } = fakePi();
  const policy = createSandboxPolicyStore();
  registerSandboxCommand(pi, { policy });
  const notices: string[] = [];
  const ctx = { ui: { notify(message: string, level?: string) { notices.push(`${level}:${message}`); } } } as any;
  const run = (input: string) => commands.get("sandbox")!.handler(input, ctx);

  await run("net=public-http bash=deny image=node:22-slim readRootExtra=/a,/b writeRootExtra=sub");
  const updated = policy.get();
  assert.equal(updated.net, "public-http");
  assert.equal(updated.bash, "deny");
  assert.equal(updated.image, "node:22-slim");
  assert.deepEqual(updated.readRootExtra, ["/a", "/b"]);
  assert.deepEqual(updated.writeRootExtra, ["sub"]);
  assert.match(JSON.stringify(entries.at(-1)?.data ?? {}), /net=public-http.*仅当前会话/);

  const beforeInvalid = policy.get();
  await run("net=open");
  assert.deepEqual(policy.get(), beforeInvalid, "非法 net 值不得部分生效");
  assert.match(notices.at(-1)!, /^warning:.*net 必须是 deny \/ public-http/);

  await run("unknown=x");
  assert.deepEqual(policy.get(), beforeInvalid);
  assert.match(notices.at(-1)!, /^warning:用法：/);

  await run("readRootExtra=");
  assert.deepEqual(policy.get().readRootExtra, [], "空列表可清空额外只读根");
  await run("image=");
  assert.equal(policy.get().image, undefined, "image= 可清空镜像回默认");
  assert.doesNotMatch(JSON.stringify(entries.at(-1)?.data ?? {}), /image=/);
  assert.equal(existsSync(join(project, ".pi")), false, "仍不创建任何沙箱设置文件");
}));

test("workflow 脚本逐调用决定子代理 sandbox（缺省 false，true 采用当前会话策略）", withTempProject(async (project) => {
  const meta = `export const meta = { name: "sandbox-opt", description: "agent sandbox opt-in" };`;
  const policy = createSandboxPolicyStore({
    mode: "container",
    image: "node:22-slim",
    readRootExtra: [project],
  });
  const seen: Array<{ sandbox: unknown; permissionRules: unknown }> = [];
  const agent = {
    async run(_prompt: string, options: any) {
      seen.push({ sandbox: options.sandbox, permissionRules: options.permissionRules });
      return "ok";
    },
  };
  await runWorkflow(`${meta}\nreturn [await agent("a"), await agent("b", { sandbox: true })];`, {
    cwd: project,
    agent,
    getSandboxPolicy: policy.get,
    persistLogs: false,
  });
  assert.equal(seen[0]!.sandbox, false, "缺省不采用沙箱");
  const adopted = seen[1]!.sandbox as any;
  assert.equal(adopted.mode, "container");
  assert.equal(adopted.image, "node:22-slim");
  assert.ok(Array.isArray(adopted.boundary.readRoot));
  assert.ok(adopted.boundary.readRoot.includes(realpathSync(project)));
  assert.ok(Array.isArray(seen[0]!.permissionRules), "权限规则独立于沙箱仍然传入");

  await assert.rejects(
    () => runWorkflow(`${meta}\nreturn agent("bad", { sandbox: "yes" });`, {
      cwd: project,
      agent,
      getSandboxPolicy: policy.get,
      persistLogs: false,
    }),
    /sandbox must be a boolean/,
  );
}));
