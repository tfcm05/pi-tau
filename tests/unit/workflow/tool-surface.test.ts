/**
 * 受边界约束的工具面判定（`agents/tool-surface.ts`）：装配期按沙箱边界给哪些工具、
 * 运行期权限门按真实参数判定已暴露工具的行为、派发时观测什么实施范围。
 * 规则语义在这里锁住，避免与主会话口径漂移。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { allowsToolUnderBoundary, observeToolSurface, resolveToolSurface, wrapBeforeToolCallWithPermissionGate, wrapToolsWithPermissionGate } from "../../../src/workflow/agents/tool-surface.js";
import type { PermissionRule } from "../../../src/permission/index.js";

const tool = (name: string) => ({ name });
const coding = [tool("read"), tool("bash"), tool("write"), tool("edit")];
const webTools = [tool("web_search"), tool("web_fetch")];
test("bash 档位为 deny 就不装配 shell，可写根为空就不装配写类工具", () => {
  const noShell = resolveToolSurface({
    boundary: { bash: "deny", net: "deny", writable: true },
    tools: coding,
  });
  assert.deepEqual(noShell.tools.map((t) => t.name), ["read", "write", "edit"]);

  const readOnly = resolveToolSurface({
    boundary: { bash: "allow", net: "deny", writable: false },
    tools: coding,
  });
  assert.deepEqual(readOnly.tools.map((t) => t.name), ["read", "bash"]);
});

test("联网档位为 deny 不追加联网取数工具，public-http 才追加（排在编码工具之后）", () => {
  const denied = resolveToolSurface({
    boundary: { bash: "allow", net: "deny", writable: true },
    tools: coding,
    webTools,
  });
  assert.deepEqual(denied.tools.map((t) => t.name), ["read", "bash", "write", "edit"]);

  const publicHttp = resolveToolSurface({
    boundary: { bash: "allow", net: "public-http", writable: true },
    tools: coding,
    webTools,
  });
  assert.deepEqual(publicHttp.tools.map((t) => t.name), ["read", "bash", "write", "edit", "web_search", "web_fetch"]);
});

test("工具暴露只看边界档位，permission 规则不参与装配期裁剪", () => {
  const boundary = { bash: "allow" as const, net: "deny" as const, writable: true };
  assert.equal(allowsToolUnderBoundary("read", boundary), true);
  assert.equal(allowsToolUnderBoundary("bash", boundary), true);
  assert.equal(allowsToolUnderBoundary("write", boundary), true);
  assert.equal(allowsToolUnderBoundary("unknown-tool", boundary), true);

  const tightened = { ...boundary, bash: "deny" as const };
  assert.equal(allowsToolUnderBoundary("bash", tightened), false, "bash 档位管 shell");

  const surface = resolveToolSurface({ boundary, tools: coding });
  assert.deepEqual(surface.tools.map((t) => t.name), ["read", "bash", "write", "edit"], "permission 规则不裁剪工具表");
});

test("grantedNames 只保留调用点自带的工具名；边界削掉的候选名进 unavailableNames", () => {
  const surface = resolveToolSurface({
    boundary: { bash: "deny", net: "deny", writable: false },
    tools: coding,
    grantedNames: new Set(["read", "write"]),
    candidates: [...coding, tool("grep")],
  });
  assert.deepEqual(surface.tools.map((t) => t.name), ["read"]);
  assert.deepEqual(surface.unavailableNames, ["bash", "write", "edit", "grep"]);
});

test("required 里的工具不可用或被排除都报边界错误", () => {
  assert.throws(
    () => resolveToolSurface({
      boundary: { bash: "deny", net: "deny", writable: true },
      tools: coding,
      required: ["read", "bash"],
    }),
    /execution boundary: required tools are not available under the call boundary: bash/,
  );
  assert.throws(
    () => resolveToolSurface({
      boundary: { bash: "allow", net: "deny", writable: true },
      tools: coding,
      required: ["bash"],
      excluded: new Set(["bash"]),
    }),
    /required tools are not available under the call boundary: bash/,
  );
  const ok = resolveToolSurface({
    boundary: { bash: "allow", net: "deny", writable: true },
    tools: coding,
    required: ["read", "write"],
    excluded: new Set(["grep"]),
  });
  assert.deepEqual(ok.tools.map((t) => t.name), ["read", "bash", "write", "edit"]);
});

test("派发时的工具面观测：命令名去重排序，文件工具与 shell 实施范围按可用名与后端判定", () => {
  const container = observeToolSurface(["write", "bash", "read", "bash"], "container");
  assert.deepEqual(container, {
    available: ["bash", "read", "write"],
    fileTools: "path-checked",
    shell: "container-admitted",
  });

  const subprocess = observeToolSurface(["bash", "grep"], "subprocess");
  assert.deepEqual(subprocess, { available: ["bash", "grep"], fileTools: "path-checked", shell: "unavailable" });

  const shellOnly = observeToolSurface(["bash"], "subprocess");
  assert.equal(shellOnly.fileTools, "unavailable", "shell 不算文件工具");

  const off = observeToolSurface([], "off");
  assert.deepEqual(off, { available: [], fileTools: "unavailable", shell: "unavailable" });
});

test("运行期权限门：按真实参数执行 path/命令规则，ask 按拒绝，动态规则下一次调用生效", async () => {
  let calls = 0;
  const fakeTool = (name: string) => ({
    name,
    async execute(_id: string, _params: any, _signal?: AbortSignal, _onUpdate?: any, _ctx?: any) {
      calls++;
      return { content: [], details: {} };
    },
  });
  const bash = fakeTool("bash");
  const read = fakeTool("read");
  let rules: PermissionRule[] = [
    { id: "deny-rm", action: "deny", match: { name: "bash", commandPattern: "^rm\\s" } },
  ];
  const [gatedBash] = wrapToolsWithPermissionGate([bash], () => rules, "/proj");
  await assert.rejects(
    () => gatedBash!.execute("t1", { command: "rm -rf build" }, undefined, undefined, {}),
    /rule deny-rm.*拒绝 bash/,
  );
  assert.equal(calls, 0, "被拒调用不能触达原工具");
  await gatedBash!.execute("t2", { command: "ls -la" }, undefined, undefined, {});
  assert.equal(calls, 1);

  rules = [{ id: "deny-secret", action: "deny", match: { name: "read", path: "**/.env" } }];
  const [gatedRead] = wrapToolsWithPermissionGate([read], () => rules, "/proj");
  await assert.rejects(
    () => gatedRead!.execute("t3", { path: ".env" }, undefined, undefined, {}),
    /rule deny-secret/,
  );
  assert.equal(calls, 1);
  await gatedRead!.execute("t4", { path: "src/a.ts" }, undefined, undefined, {});
  assert.equal(calls, 2);

  rules = [{ id: "ask-read", action: "ask", match: { name: "read", path: "**/src/**" } }];
  await assert.rejects(
    () => gatedRead!.execute("t5", { path: "src/a.ts" }, undefined, undefined, {}),
    /需要确认.*按拒绝处理/,
  );
  assert.equal(calls, 2, "子代理的 ask 不触达原工具");
});

test("tool_call 钩子权限门：覆盖 customTools 之外的扩展工具，原钩子先执行，customTools 跳过", async () => {
  let previousCalls = 0;
  let rules: PermissionRule[] = [{ id: "deny-ext", action: "deny", match: { name: "mcp_tool" } }];
  const hook = wrapBeforeToolCallWithPermissionGate(
    async () => {
      previousCalls++;
      return undefined;
    },
    () => rules,
    "/proj",
    new Set(["read"]),
  );
  const denied = await hook({ toolCall: { name: "mcp_tool" }, args: {} });
  assert.equal(denied?.block, true);
  assert.match(denied?.reason ?? "", /rule deny-ext.*拒绝 mcp_tool/);
  assert.equal(previousCalls, 1);

  rules = [{ id: "deny-read-only", action: "deny", match: { name: "read" } }];
  const skipped = await hook({ toolCall: { name: "read" }, args: { path: "src/a.ts" } });
  assert.equal(skipped, undefined, "customTools 已由包装门判断，钩子不重复拦截");
  assert.equal(previousCalls, 2);

  rules = [{ id: "ask-ext", action: "ask", match: { name: "mcp_tool" } }];
  const ask = await hook({ toolCall: { name: "mcp_tool" }, args: {} });
  assert.equal(ask?.block, true);
  assert.match(ask?.reason ?? "", /需要确认.*按拒绝处理/);
});
