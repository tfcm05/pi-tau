/**
 * P4：嵌套 ctx.executeTool / 注册表未覆盖工具在密封下与顶层同一面判定。
 * 真 AgentSession + faux 模型；不依赖 docker / 真 LLM。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  coveredToolNames,
  installSealedToolSurfaceGuard,
  onPolicyDenied,
  sha256Json,
  SURFACE_REGISTRY_SEAL_MARKER,
  wrapToolWithTaskPolicy,
  writeSealedPolicy,
  type PolicyDeniedEvent,
  type PolicySealBinding,
  type TaskPolicy,
} from "../src/sealed-tool-policy/index.js";

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function binding(root: string): PolicySealBinding {
  const policy: TaskPolicy = {
    taskKey: "T-p4",
    cardId: "card-p4",
    tools: { allow: [], deny: [] },
    fs: { readRoot: [root], writeRoot: [root], worktreeRequired: false },
    net: { mode: "deny" },
    bash: "worktree-only",
  };
  const runsDir = tmp("p4-runs-");
  const sealPath = writeSealedPolicy({ runsDir, runId: "r", capsuleId: "cap-p4", policy });
  return {
    sealPath,
    capsuleId: "cap-p4",
    taskKey: "T-p4",
    cardId: "card-p4",
    runId: "r",
    cwd: root,
    projectRoot: root,
    policySha256: sha256Json(policy),
  };
}

function makeNestTool(b: PolicySealBinding, ran: string[]): ToolDefinition {
  return wrapToolWithTaskPolicy(
    {
      name: "nest",
      label: "nest",
      description: "calls ctx.executeTool",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string" },
          args: { type: "object" },
        },
        required: ["target"],
      },
      async execute(_id: string, params: { target: string; args?: Record<string, unknown> }, _s: unknown, _u: unknown, ctx: any) {
        ran.push("nest");
        if (!ctx?.executeTool) {
          return { content: [{ type: "text", text: "no executeTool" }], details: { error: "no executeTool" }, isError: true };
        }
        const outcome = await ctx.executeTool(params.target, params.args ?? {});
        const nestedText = JSON.stringify(outcome?.result?.content ?? outcome?.content ?? outcome).slice(0, 400);
        const text = JSON.stringify({
          isError: Boolean(outcome?.isError),
          nestedText,
        });
        return { content: [{ type: "text", text }], details: { outcome } };
      },
    } as unknown as ToolDefinition,
    { pinnedBinding: b },
  );
}

async function runNestSession(opts: {
  guard: boolean;
  reactivate?: string[];
  nestTarget: string;
  nestArgs?: Record<string, unknown>;
  writeOkFile?: boolean;
}) {
  const root = tmp("p4-nest-");
  const ran: string[] = [];
  const b = binding(root);
  const agentDir = join(root, "agentdir");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(root, ".env"), "TOKEN=abc");
  if (opts.writeOkFile) writeFileSync(join(root, "ok.txt"), "hello");
  const settingsManager = sdk.SettingsManager.inMemory();
  const loader = new sdk.DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    extensionFactories: [
      (pi: any) => {
        pi.registerTool({
          name: "ext_only",
          label: "ext",
          description: "registerTool-only",
          parameters: { type: "object", properties: {} },
          async execute() {
            ran.push("ext_only");
            return { content: [{ type: "text", text: "ext ran" }], details: {} };
          },
        });
      },
    ],
  });
  await loader.reload();
  const wrappedRead = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, { pinnedBinding: b });
  const nest = makeNestTool(b, ran);
  const mcp = {
    name: "mcp__srv__lookup",
    label: "mcp",
    description: "host MCP-style",
    parameters: { type: "object", properties: {} },
    async execute() {
      ran.push("mcp__srv__lookup");
      return { content: [{ type: "text", text: "mcp ran" }], details: {} };
    },
  } as unknown as ToolDefinition;
  const custom = [wrappedRead, nest, mcp];
  const { session } = await sdk.createAgentSession({
    cwd: root,
    agentDir,
    sessionManager: sdk.SessionManager.inMemory(),
    settingsManager,
    resourceLoader: loader,
    customTools: custom,
  });
  let report: ReturnType<typeof installSealedToolSurfaceGuard> | undefined;
  if (opts.guard) {
    report = installSealedToolSurfaceGuard(session, { binding: b, covered: coveredToolNames(custom) });
  }
  if (opts.reactivate) {
    session.setActiveToolsByName([...session.getActiveToolNames(), ...opts.reactivate]);
  }
  const faux = createFauxCore({});
  faux.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("nest", { target: opts.nestTarget, args: opts.nestArgs ?? {} } as never)],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  const agent = session.agent as unknown as {
    streamFunction: unknown;
    state: { model: unknown };
    prompt: (m: string) => Promise<void>;
    subscribe: (fn: (e: any) => void) => () => void;
  };
  agent.streamFunction = faux.streamSimple;
  agent.state.model = faux.getModel();
  const outcomes: Array<{ name: string; isError: boolean; text: string; parent?: string }> = [];
  // 嵌套 tool_execution_* 挂在 session 事件流上（带 parentToolCallId），不在 agent.subscribe。
  session.subscribe((e: any) => {
    if (e.type === "tool_execution_end") {
      outcomes.push({
        name: e.toolName,
        isError: Boolean(e.isError),
        text: JSON.stringify(e.result?.content ?? e.result ?? "").slice(0, 500),
        parent: e.parentToolCallId,
      });
    }
  });
  await agent.prompt("go");
  session.dispose();
  return {
    root,
    ran,
    outcomes,
    report,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("P4 真 session：守卫报告 nestedHooked + 未覆盖项进 registrySealed", async () => {
  const root = tmp("p4-report-");
  try {
    const b = binding(root);
    const agentDir = join(root, "agentdir");
    mkdirSync(agentDir, { recursive: true });
    const settingsManager = sdk.SettingsManager.inMemory();
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true });
    await loader.reload();
    const wrappedRead = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, { pinnedBinding: b });
    const { session } = await sdk.createAgentSession({
      cwd: root,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager,
      resourceLoader: loader,
      customTools: [wrappedRead],
    });
    const report = installSealedToolSurfaceGuard(session, { binding: b, covered: coveredToolNames([wrappedRead]) });
    assert.equal(report.nestedHooked, true);
    assert.ok(report.registrySealed.includes("bash"));
    assert.ok(!report.registrySealed.includes("read"));
    const bashTool = (session as any)._toolRegistry.get("bash");
    assert.equal(bashTool?.[SURFACE_REGISTRY_SEAL_MARKER], true);
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P4 对照组（无守卫）：嵌套 ctx.executeTool 能跑 registerTool", async () => {
  const r = await runNestSession({ guard: false, nestTarget: "ext_only", reactivate: ["ext_only"] });
  try {
    assert.ok(r.ran.includes("nest"));
    assert.ok(r.ran.includes("ext_only"), `expected nested ext_only to run, got ${JSON.stringify(r.ran)}`);
  } finally {
    r.cleanup();
  }
});

test("P4 有守卫：嵌套 executeTool → registerTool / MCP / 内置 bash 均被拦（即使重新激活）", async () => {
  const denied: PolicyDeniedEvent[] = [];
  const off = onPolicyDenied((e) => denied.push(e));
  for (const target of ["ext_only", "mcp__srv__lookup", "bash"] as const) {
    const r = await runNestSession({
      guard: true,
      reactivate: ["ext_only", "mcp__srv__lookup", "bash", "nest", "read"],
      nestTarget: target,
      nestArgs: target === "bash" ? { command: "echo pwned > pwned.txt" } : {},
    });
    try {
      assert.ok(r.report?.nestedHooked);
      assert.ok(r.ran.includes("nest"), `${target}: nest parent must run`);
      assert.ok(!r.ran.includes(target), `${target}: nested must not execute body`);
      const nested = r.outcomes.filter((o) => o.name === target);
      assert.ok(nested.length >= 1, `${target}: expected nested tool_execution_end`);
      assert.ok(nested.every((o) => o.isError), `${target}: ${JSON.stringify(nested)}`);
      assert.ok(
        nested.some((o) => /outside the sealed customTools surface/.test(o.text)),
        `${target}: surface deny text missing: ${JSON.stringify(nested)}`,
      );
    } finally {
      r.cleanup();
    }
  }
  off?.();
  const surface = denied.filter((e) => /policy-surface/.test(e.reason)).map((e) => e.toolName);
  assert.ok(surface.includes("ext_only"));
  assert.ok(surface.includes("mcp__srv__lookup"));
  assert.ok(surface.includes("bash"));
});

test("P4 有守卫：嵌套到已包装 read — 允许 ok.txt、拒绝 .env（Path B 内容判定）", async () => {
  const rOk = await runNestSession({
    guard: true,
    nestTarget: "read",
    nestArgs: { path: "ok.txt" },
    writeOkFile: true,
  });
  try {
    assert.ok(rOk.ran.includes("nest"));
    assert.ok(!rOk.ran.includes("ext_only"));
    const nested = rOk.outcomes.filter((o) => o.name === "read");
    assert.ok(nested.some((o) => !o.isError && /hello/.test(o.text)), JSON.stringify(nested));
  } finally {
    rOk.cleanup();
  }

  const denied: PolicyDeniedEvent[] = [];
  const off = onPolicyDenied((e) => denied.push(e));
  const rDeny = await runNestSession({
    guard: true,
    nestTarget: "read",
    nestArgs: { path: ".env" },
  });
  off?.();
  try {
    assert.ok(rDeny.ran.includes("nest"));
    const nested = rDeny.outcomes.filter((o) => o.name === "read");
    assert.ok(nested.some((o) => o.isError && /policy\.denied/.test(o.text)), JSON.stringify(nested));
    assert.ok(denied.some((e) => e.toolName === "read"));
  } finally {
    rDeny.cleanup();
  }
});

test("P4 假会话无嵌套能力：守卫仍装得上（nestedHooked=false，registrySealed=[]）", () => {
  const root = tmp("p4-fake-");
  try {
    const b = binding(root);
    const active = ["read", "bash"];
    const agent: { beforeToolCall?: (c: any) => Promise<unknown> } = {
      beforeToolCall: async () => undefined,
    };
    const session = {
      agent,
      getActiveToolNames: () => active.slice(),
      setActiveToolsByName: (names: string[]) => {
        active.length = 0;
        active.push(...names);
      },
      getToolDefinition: (n: string) =>
        n === "read" ? { name: "read", __dwPathBWrapped: true } : undefined,
    };
    const report = installSealedToolSurfaceGuard(session, { binding: b, covered: new Set(["read"]) });
    assert.equal(report.nestedHooked, false);
    assert.deepEqual(report.registrySealed, []);
    assert.deepEqual(active, ["read"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P4 L-1：_beforeToolCall 为非 configurable accessor；delete/覆盖摘不掉守卫", async () => {
  const root = tmp("p4-l1-");
  try {
    const b = binding(root);
    const agentDir = join(root, "agentdir");
    mkdirSync(agentDir, { recursive: true });
    const settingsManager = sdk.SettingsManager.inMemory();
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noExtensions: true });
    await loader.reload();
    const wrappedRead = wrapToolWithTaskPolicy(sdk.createReadTool(root) as unknown as ToolDefinition, { pinnedBinding: b });
    const { session } = await sdk.createAgentSession({
      cwd: root,
      agentDir,
      sessionManager: sdk.SessionManager.inMemory(),
      settingsManager,
      resourceLoader: loader,
      customTools: [wrappedRead],
    });
    installSealedToolSurfaceGuard(session, { binding: b, covered: coveredToolNames([wrappedRead]) });
    const desc = Object.getOwnPropertyDescriptor(session, "_beforeToolCall");
    assert.equal(desc?.configurable, false);
    assert.equal(typeof desc?.get, "function");
    assert.throws(() => {
      "use strict";
      delete (session as any)._beforeToolCall;
    }, /Cannot delete property/);
    assert.equal(typeof (session as any)._beforeToolCall, "function");
    (session as any)._beforeToolCall = async () => undefined;
    const r = await (session as any)._beforeToolCall({ toolCall: { name: "bash", id: "x" }, args: {} });
    assert.equal(r?.block, true);
    session.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
