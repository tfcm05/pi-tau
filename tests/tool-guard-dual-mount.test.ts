/** ToolGuard：Path A ∪ Path B 双挂仍武装；evaluateSealedToolCall 为唯一判定核。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import policyGateExtension from "../src/sealed-tool-policy/gate-extension.js";
import { PATH_B_WRAP_MARKER, maybeWrapToolsForActiveSeal, wrapToolWithTaskPolicy } from "../src/sealed-tool-policy/path-b.js";
import { ToolGuard } from "../src/sealed-tool-policy/tool-guard.js";
import { evaluateSealedToolCall } from "../src/sealed-tool-policy/decide.js";
import { prepareAgentPolicyGate } from "../src/sealed-tool-policy/prepare-agent.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const root = join(fileURLToPath(new URL("..", import.meta.url)));

test("ToolGuard.prepare/enforce 即 prepareAgentPolicyGate + evaluateSealedToolCall", () => {
  assert.equal(ToolGuard.prepare, prepareAgentPolicyGate);
  assert.equal(ToolGuard.enforce, evaluateSealedToolCall);
});

test("Path A 挂载点：gate-extension 注册 tool_call", () => {
  const recorded = new Map<string, number>();
  const mockPi = {
    on(event: string) {
      recorded.set(event, (recorded.get(event) ?? 0) + 1);
      return () => undefined;
    },
  } as unknown as ExtensionAPI & { __dwPolicyGate?: string };
  policyGateExtension(mockPi);
  assert.ok((recorded.get("tool_call") ?? 0) >= 1, "Path A must register tool_call");
  assert.ok(mockPi.__dwPolicyGate, "Path A marker");
});

test("Path B 挂载点：wrap 标记仍武装", () => {
  const tool = {
    name: "bash",
    description: "t",
    parameters: {} as never,
    async execute() {
      return { content: [{ type: "text" as const, text: "ok" }] };
    },
  };
  const wrapped = wrapToolWithTaskPolicy(tool as never);
  assert.equal((wrapped as { [PATH_B_WRAP_MARKER]?: boolean })[PATH_B_WRAP_MARKER], true);
  // 无 ALS 密封时 maybeWrap 不改表（不误伤）
  const passthrough = maybeWrapToolsForActiveSeal([tool as never]);
  assert.equal(passthrough[0], tool);
});

test("源码静态：runner 仍 import Path B；gate 仍为 Path A 入口", () => {
  const runner = readFileSync(join(root, "src/agents/agent/runner.ts"), "utf8");
  assert.match(runner, /maybeWrapToolsForActiveSeal/);
  const gate = readFileSync(join(root, "src/sealed-tool-policy/gate-extension.ts"), "utf8");
  assert.match(gate, /evaluateSealedToolCall/);
  const pathB = readFileSync(join(root, "src/sealed-tool-policy/path-b.ts"), "utf8");
  assert.match(pathB, /evaluateSealedToolCall/);
  // 共享沙箱：tool-sandbox 从 sandbox-shared 取 dockerClientEnv，不复制敏感名单
  const toolSb = readFileSync(join(root, "src/sealed-tool-policy/tool-sandbox.ts"), "utf8");
  assert.match(toolSb, /sandbox-shared/);
  assert.doesNotMatch(toolSb, /SENSITIVE_ENV_PREFIXES/);
});
