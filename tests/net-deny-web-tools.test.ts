/**
 * net=deny 必须拦固有联网工具（web_search / web_fetch / web_*），即使入参无 URL。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateToolCall, isInherentNetworkTool } from "../src/sealed-tool-policy/enforce.js";
import type { TaskPolicy } from "../src/sealed-tool-policy/types.js";

function denyNetPolicy(cwd: string): TaskPolicy {
  return {
    taskKey: "T",
    cardId: "card-t",
    tools: { allow: [], deny: ["workflow", "workflow_control"] },
    fs: { readRoot: [cwd], writeRoot: [cwd], worktreeRequired: false },
    net: { mode: "deny" },
    bash: "worktree-only",
  };
}

test("isInherentNetworkTool 识别 web_search / web_fetch / web_*", () => {
  assert.equal(isInherentNetworkTool("web_search"), true);
  assert.equal(isInherentNetworkTool("web_fetch"), true);
  assert.equal(isInherentNetworkTool("Web_Search"), true);
  assert.equal(isInherentNetworkTool("web_custom"), true);
  assert.equal(isInherentNetworkTool("read"), false);
  assert.equal(isInherentNetworkTool("bash"), false);
});

test("net=deny：web_search（仅 query、无 URL）→ deny", () => {
  const policy = denyNetPolicy("/tmp");
  const d = evaluateToolCall(policy, {
    toolName: "web_search",
    input: { query: "latest news" },
    cwd: "/tmp",
    projectRoot: "/tmp",
  });
  assert.equal(d.allow, false);
  assert.match((d as { reason: string }).reason, /net=deny: blocked network tool web_search/);
});

test("net=deny：web_fetch → deny", () => {
  const policy = denyNetPolicy("/tmp");
  const d = evaluateToolCall(policy, {
    toolName: "web_fetch",
    input: { url: "https://example.com" },
    cwd: "/tmp",
    projectRoot: "/tmp",
  });
  assert.equal(d.allow, false);
  assert.match((d as { reason: string }).reason, /net=deny/);
});

test("net=public-http：web_search 仍允许（非 deny）", () => {
  const policy: TaskPolicy = {
    ...denyNetPolicy("/tmp"),
    net: { mode: "public-http" },
  };
  const d = evaluateToolCall(policy, {
    toolName: "web_search",
    input: { query: "x" },
    cwd: "/tmp",
    projectRoot: "/tmp",
  });
  assert.equal(d.allow, true);
});

test("bash worktree-only：mksh/yash/fish/oksh/csh/tcsh -c 与名单内壳一样拒", () => {
  const policy = denyNetPolicy("/tmp");
  for (const cmd of [
    "mksh -c 'curl http://x'",
    "yash -c 'wget http://x'",
    "fish -c 'curl http://x'",
    "/usr/bin/fish -c 'wget http://x'",
    "oksh -c 'curl http://x'",
    "csh -c 'wget http://x'",
    "tcsh -c 'curl http://x'",
  ]) {
    const d = evaluateToolCall(policy, {
      toolName: "bash",
      input: { command: cmd },
      cwd: "/tmp",
      projectRoot: "/tmp",
    });
    assert.equal(d.allow, false, cmd);
  }
});
