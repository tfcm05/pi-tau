import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkflowAgent } from "../../../src/workflow/agents/agent/runner.js";
import { getAgentSessionFactory, installHostCreateAgentSession } from "../../../src/workflow/agents/agent/host-sdk.js";
import { withTempCwd } from "../../helpers/manager-fixtures.js";
import type { PermissionRule } from "../../../src/permission/index.js";

test("sandboxed subagent removes extension tools that bypass boundary assembly", withTempCwd(async (cwd) => {
  const savedFactory = getAgentSessionFactory();
  const listeners: Array<(event: any) => void> = [];
  let activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "rogue_extension_tool"];
  const surfaceObservations: string[][] = [];
  let factoryCalled = false;

  installHostCreateAgentSession((async () => {
    factoryCalled = true;
    const session = {
      getActiveToolNames: () => [...activeTools],
      setActiveToolsByName: (names: string[]) => {
        activeTools = [...names];
      },
      bindExtensions: async () => {},
      subscribe: (listener: (event: any) => void) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      prompt: async () => {
        for (const listener of listeners) {
          listener({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              usage: { input: 1, output: 1, totalTokens: 2 },
            },
          });
        }
      },
      dispose: () => {},
      messages: [],
    };
    return { session } as any;
  }) as any);

  try {
    const runner = new WorkflowAgent({ cwd });
    const result = await runner.run("check", {
      sandbox: {
        mode: "subprocess",
        boundary: { cwd, readRoot: [cwd], writeRoot: [cwd] },
        net: "deny",
        bash: "allow",
      },
      onToolSurface: (observation) => surfaceObservations.push([...observation.available]),
    });
    assert.equal(result, "done");
    assert.equal(factoryCalled, true);
    assert.equal(activeTools.includes("rogue_extension_tool"), false);
    assert.equal(activeTools.includes("read"), true);
    assert.equal(surfaceObservations.at(-1)?.includes("rogue_extension_tool"), false);
    assert.equal(surfaceObservations.at(-1)?.includes("read"), true);
  } finally {
    installHostCreateAgentSession(savedFactory);
  }
}));

test("sandboxed subagent fails closed when an extension tool stays callable outside the boundary", withTempCwd(async (cwd) => {
  const savedFactory = getAgentSessionFactory();
  installHostCreateAgentSession((async () => {
    const session = {
      getActiveToolNames: () => ["read"],
      getCallableToolNames: () => ["read", "deferred_extension_tool"],
      setActiveToolsByName: () => {},
      bindExtensions: async () => {},
      dispose: () => {},
      messages: [],
    };
    return { session } as any;
  }) as any);
  try {
    const runner = new WorkflowAgent({ cwd });
    await assert.rejects(
      () => runner.run("check", {
        sandbox: {
          mode: "subprocess",
          boundary: { cwd, readRoot: [cwd], writeRoot: [cwd] },
          net: "deny",
          bash: "allow",
        },
      }),
      /tools outside the execution boundary are active or callable: deferred_extension_tool/,
    );
  } finally {
    installHostCreateAgentSession(savedFactory);
  }
}));

test("non-sandbox subagent permission hook covers extension tools while customTools stay on their wrapper", withTempCwd(async (cwd) => {
  const savedFactory = getAgentSessionFactory();
  const listeners: Array<(event: any) => void> = [];
  let priorCalls = 0;
  let created: any;
  installHostCreateAgentSession((async () => {
    const session: any = {
      async _beforeToolCall(_context: any) {
        priorCalls++;
        return undefined;
      },
      agent: { beforeToolCall: (context: any) => session._beforeToolCall(context) },
      getActiveToolNames: () => ["read", "mcp_tool"],
      bindExtensions: async () => {},
      subscribe: (listener: (event: any) => void) => {
        listeners.push(listener);
        return () => {
          const index = listeners.indexOf(listener);
          if (index >= 0) listeners.splice(index, 1);
        };
      },
      prompt: async () => {
        for (const listener of listeners) {
          listener({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              usage: { input: 1, output: 1, totalTokens: 2 },
            },
          });
        }
      },
      dispose: () => {},
      messages: [],
    };
    created = session;
    return { session } as any;
  }) as any);
  const rules: PermissionRule[] = [
    { id: "deny-ext", action: "deny", match: { name: "mcp_tool" } },
    { id: "deny-read", action: "deny", match: { name: "read" } },
  ];
  try {
    const runner = new WorkflowAgent({ cwd });
    await runner.run("check", { permissionRules: rules });
    const before = created.agent.beforeToolCall as (context: any) => Promise<any>;
    const ext = await before({ toolCall: { name: "mcp_tool" }, args: {} });
    assert.equal(ext?.block, true);
    assert.match(ext?.reason ?? "", /rule deny-ext.*拒绝 mcp_tool/);
    assert.equal(priorCalls, 1, "原有 tool_call 钩子仍先执行");
    const nested = await created._beforeToolCall({ toolCall: { name: "mcp_tool" }, args: {} });
    assert.equal(nested?.block, true, "嵌套 ctx.executeTool 路径同样拦截");
    assert.equal(priorCalls, 2);
    const custom = await before({ toolCall: { name: "read" }, args: { path: "src/a.ts" } });
    assert.equal(custom, undefined, "customTools 由包装门处理，钩子不重复拦截");
    assert.equal(priorCalls, 3);
  } finally {
    installHostCreateAgentSession(savedFactory);
  }
}));
