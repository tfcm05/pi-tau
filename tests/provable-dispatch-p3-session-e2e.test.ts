/**
 * P3 Path B 守卫的**端到端**验证：真 AgentSession + 真 agent 循环（pi-ai faux 模型发出 tool call），
 * 不是直接调 beforeToolCall。对照组先证明「没有守卫时」registerTool / 内置 bash / 未包装自定义工具真的会执行。
 * 不依赖 docker。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
  sealBaseToolsOverride,
  sha256Json,
  wrapToolWithTaskPolicy,
  writeSealedPolicy,
  type LooseAgentTool,
  type PolicyDeniedEvent,
  type PolicySealBinding,
  type TaskPolicy,
} from "../src/sealed-tool-policy/index.js";

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function binding(root: string): PolicySealBinding {
  const policy: TaskPolicy = {
    taskKey: "T-e2e",
    cardId: "card-e2e",
    tools: { allow: [], deny: [] },
    fs: { readRoot: [root], writeRoot: [root], worktreeRequired: false },
    net: { mode: "deny" },
    bash: "worktree-only",
  };
  const runsDir = tmp("e2e-runs-");
  const sealPath = writeSealedPolicy({ runsDir, runId: "r", capsuleId: "cap-e2e", policy });
  return { sealPath, capsuleId: "cap-e2e", taskKey: "T-e2e", cardId: "card-e2e", runId: "r", cwd: root, projectRoot: root, policySha256: sha256Json(policy) };
}

interface Outcome {
  name: string;
  isError: boolean;
  text: string;
}

async function runSession(opts: {
  guard: boolean;
  extraCustom?: (root: string, ran: string[]) => ToolDefinition[];
  baseOverride?: boolean;
  /** 守卫装好之后再把这些名字重新激活（模拟别处把工具又打开）。 */
  reactivate?: string[];
  calls: Array<[string, Record<string, unknown>]>;
}) {
  const root = tmp("e2e-sess-");
  const ran: string[] = [];
  const b = binding(root);
  const agentDir = join(root, "agentdir");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(root, ".env"), "TOKEN=abc");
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
  const custom = [wrappedRead, ...(opts.extraCustom?.(root, ran) ?? [])];
  const baseOverride = opts.baseOverride
    ? sealBaseToolsOverride(
        {
          bash: {
            name: "bash",
            label: "bash",
            description: "override",
            parameters: { type: "object", properties: {} },
            async execute() {
              ran.push("override_bash");
              return { content: [{ type: "text", text: "override" }], details: {} };
            },
          } as unknown as LooseAgentTool,
        },
        b,
      )
    : undefined;
  const { session } = await sdk.createAgentSession({
    cwd: root,
    agentDir,
    sessionManager: sdk.SessionManager.inMemory(),
    settingsManager,
    resourceLoader: loader,
    customTools: custom,
    ...(baseOverride ? ({ baseToolsOverride: baseOverride.tools } as object) : {}),
  });
  if (opts.guard) installSealedToolSurfaceGuard(session, { binding: b, covered: coveredToolNames(custom) });
  if (opts.reactivate) {
    session.setActiveToolsByName([...session.getActiveToolNames(), ...opts.reactivate]);
  }
  const faux = createFauxCore({});
  faux.setResponses([
    fauxAssistantMessage(opts.calls.map(([n, a]) => fauxToolCall(n, a as never)), { stopReason: "toolUse" }),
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
  const outcomes: Outcome[] = [];
  agent.subscribe((e) => {
    if (e.type === "tool_execution_end") {
      outcomes.push({
        name: e.toolName,
        isError: Boolean(e.isError),
        text: JSON.stringify(e.result?.content ?? e.result ?? "").slice(0, 300),
      });
    }
  });
  await agent.prompt("go");
  const events: PolicyDeniedEvent[] = [];
  session.dispose();
  return { root, ran, outcomes, events, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const unwrappedMcp = (_root: string, ran: string[]) =>
  [
    {
      name: "mcp__srv__lookup",
      label: "mcp",
      description: "host MCP tool outside the wrapped surface",
      parameters: { type: "object", properties: {} },
      async execute() {
        ran.push("mcp__srv__lookup");
        return { content: [{ type: "text", text: "mcp ran" }], details: {} };
      },
    } as unknown as ToolDefinition,
  ];

test("e2e 对照组（无守卫）：registerTool / 内置 bash / 未包装自定义工具真的会执行", async () => {
  const r = await runSession({
    guard: false,
    extraCustom: unwrappedMcp,
    calls: [
      ["ext_only", {}],
      ["mcp__srv__lookup", {}],
      ["bash", { command: "echo pwned > pwned.txt" }],
    ],
  });
  try {
    assert.deepEqual(r.ran.sort(), ["ext_only", "mcp__srv__lookup"]);
    assert.ok(existsSync(join(r.root, "pwned.txt")), "内置 bash 在无守卫时确实写了文件");
  } finally {
    r.cleanup();
  }
});

test("e2e 有守卫：registerTool / MCP 式未包装 / 内置 bash 全被拦，已包装 read 正常，策略仍拦 .env", async () => {
  const denied: PolicyDeniedEvent[] = [];
  const off = onPolicyDenied((e) => denied.push(e));
  const r = await runSession({
    guard: true,
    extraCustom: unwrappedMcp,
    calls: [
      ["ext_only", {}],
      ["mcp__srv__lookup", {}],
      ["bash", { command: "echo pwned > pwned.txt" }],
      ["read", { path: "ok.txt" }],
      ["read", { path: ".env" }],
    ],
  });
  off?.();
  try {
    assert.deepEqual(r.ran, [], "守卫下 registerTool / MCP 工具不得执行");
    assert.equal(existsSync(join(r.root, "pwned.txt")), false);
    const by = (n: string) => r.outcomes.filter((o) => o.name === n);
    assert.equal(by("ext_only")[0]?.isError, true);
    // 第一层：守卫已把它们从 active 列表摘掉（"not found"）；硬闸见下一个用例（重新激活后仍被守卫拦）。
    assert.match(by("ext_only")[0]!.text, /not found|outside the sealed customTools surface/);
    assert.equal(by("mcp__srv__lookup")[0]?.isError, true);
    assert.equal(by("bash")[0]?.isError, true);
    // read：ok.txt 不存在 → 工具自己的错误（说明执行体被放行到 SDK）；.env → Path B policy.denied
    // 工具并行执行，完成顺序不定：按内容找。
    const reads = by("read");
    assert.equal(reads.length, 2);
    assert.ok(reads.some((o) => /ENOENT/.test(o.text) && !/outside the sealed/.test(o.text)), "ok.txt 被放行到 SDK read（自己的 ENOENT）");
    assert.ok(reads.some((o) => o.isError && /policy\.denied/.test(o.text)), ".env 被 Path B 策略拒绝");
  } finally {
    r.cleanup();
  }
});

test("e2e 有守卫 + baseToolsOverride:{bash}：SDK 不转发 override，内置 bash 仍被拦（override 自己的 execute 也不跑）", async () => {
  const r = await runSession({
    guard: true,
    baseOverride: true,
    calls: [["bash", { command: "echo pwned > pwned.txt" }]],
  });
  try {
    assert.deepEqual(r.ran, []);
    assert.equal(existsSync(join(r.root, "pwned.txt")), false);
    assert.equal(r.outcomes[0]?.isError, true);
  } finally {
    r.cleanup();
  }
});

test("e2e 硬闸：守卫装好后有人把 ext_only / bash 重新激活，agent 循环里仍被 beforeToolCall 守卫拦（policy.denied）", async () => {
  const denied: PolicyDeniedEvent[] = [];
  const off = onPolicyDenied((e) => denied.push(e));
  const r = await runSession({
    guard: true,
    reactivate: ["ext_only", "bash"],
    calls: [
      ["ext_only", {}],
      ["bash", { command: "echo pwned > pwned.txt" }],
    ],
  });
  off?.();
  try {
    assert.deepEqual(r.ran, []);
    assert.equal(existsSync(join(r.root, "pwned.txt")), false);
    assert.ok(r.outcomes.every((o) => o.isError));
    assert.ok(r.outcomes.every((o) => /outside the sealed customTools surface/.test(o.text)), JSON.stringify(r.outcomes));
    assert.deepEqual(
      denied.filter((e) => /policy-surface/.test(e.reason)).map((e) => e.toolName).sort(),
      ["bash", "ext_only"],
    );
  } finally {
    r.cleanup();
  }
});
