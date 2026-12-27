/**
 * 执行边界的显示措辞：运行级边界参数仍标规则组/宿主紧默认，Agent 派发边界来自当前会话沙箱策略。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAgentBoundary,
  formatRunBoundary,
} from "../../../src/workflow/ui/display/execution-boundary.js";

test("参数来源 group 显示为规则组、host 显示为宿主紧默认", () => {
  const group = formatRunBoundary({
    source: "group",
    orchestrator: { required: "worker", started: "worker" },
  });
  assert.match(group, /参数来源 规则组/);

  const host = formatRunBoundary({
    source: "host",
    orchestrator: { required: "worker", started: "worker" },
  });
  assert.match(host, /参数来源 宿主紧默认/);

  const missing = formatRunBoundary(undefined);
  assert.match(missing, /未知|无可核验/);
});

test("Agent 派发记录：报告的是沙箱边界（读写根），不是「允许/拒绝」裁决", () => {
  const lines = formatAgentBoundary({
    source: "settings",
    sandbox: { readRoots: ["/proj"], writeRoots: ["/proj"] },
    required: { tools: ["read"], network: "deny", worktree: false, hostGate: false },
    workspace: { kind: "project", root: "/proj", cwd: "/proj" },
  });
  assert.match(lines[0]!, /沙箱策略/);
  assert.ok(lines.some((l) => /可读根：.*可写根：/.test(l)), "应报告沙箱边界（读/写根）");
  assert.ok(!lines.some((l) => /获准工具范围/.test(l)), "不应再有授权口径的描述");
});

test("Agent 派发记录：展示沙箱策略字段与权限组/生效规则", () => {
  const lines = formatAgentBoundary({
    source: "settings",
    sandbox: {
      adopted: true,
      mode: "container",
      image: "node:22-slim",
      net: "deny",
      bash: "allow",
      readRoots: ["/proj"],
      writeRoots: ["/proj"],
    },
    required: { tools: ["read"], network: "deny", bash: "allow", worktree: true, hostGate: false },
    permission: { group: "research", rules: ["research-deny", "ask-net-bash"] },
    workspace: { kind: "project", root: "/proj", cwd: "/proj" },
  });
  assert.ok(lines.some((l) => /后端 容器.*镜像 node:22-slim.*联网 deny.*bash 允许/.test(l)));
  assert.ok(lines.some((l) => /权限：规则组 research；生效规则 research-deny, ask-net-bash/.test(l)));
});
