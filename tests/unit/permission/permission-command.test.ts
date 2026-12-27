/**
 * `/permission` 命令：当前会话临时全开 bash 或 tool（`tool` 省略名字 = 全部工具），
 * 只跳过 `ask`，显式 `deny` 仍优先；状态不落盘、按会话隔离。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  registerPermissionCommand,
  registerRuleGate,
  SessionPermissionApprovals,
} from "../../../src/permission/index.js";

type Handler = (event: any, ctx: any) => Promise<any>;
type Command = { handler: (args: string, ctx: any) => Promise<void>; getArgumentCompletions?: (prefix: string) => any[] };

function withProject(fn: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "ptau-permission-command-"));
    try {
      await fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function writeRules(root: string, content: unknown) {
  const dir = join(root, ".pi", "permission", "rules");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rules.json"), JSON.stringify(content), "utf8");
}

function setup(root: string, toolNames = ["bash", "workflow", "web_fetch", "read"]) {
  const handlers: Handler[] = [];
  const commands = new Map<string, Command>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const approvals = new SessionPermissionApprovals();
  const pi = {
    on: (_event: string, handler: Handler) => {
      handlers.push(handler);
      return () => {};
    },
    registerCommand: (name: string, command: Command) => {
      commands.set(name, command);
    },
    appendEntry: (type: string, data: unknown) => {
      entries.push({ type, data });
    },
    sendMessage: () => {},
    getAllTools: () => toolNames.map((name) => ({ name })),
  } as unknown as ExtensionAPI;
  registerRuleGate(pi, { getCwd: () => root, approvals });
  registerPermissionCommand(pi, { approvals });
  const call = (toolName: string, input: Record<string, unknown>, ctx: any) =>
    handlers[0]!({ toolName, input }, ctx);
  const command = async (args: string, sessionId: string, ui: Record<string, unknown> = {}) => {
    const ctx = {
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify: () => {}, ...ui },
    };
    await commands.get("permission")!.handler(args, ctx);
    return ctx;
  };
  return {
    approvals,
    call,
    command,
    commands,
    entries,
    lastText: () => String((entries.at(-1)?.data as { text?: unknown } | undefined)?.text ?? ""),
  };
}

function sessionCtx(sessionId: string) {
  return { sessionManager: { getSessionId: () => sessionId }, hasUI: false };
}

function confirmCtx(sessionId: string, answer = false) {
  let asked = 0;
  return {
    ctx: {
      sessionManager: { getSessionId: () => sessionId },
      hasUI: true,
      ui: {
        confirm: async () => {
          asked++;
          return answer;
        },
      },
    },
    get asked() {
      return asked;
    },
  };
}

test("/permission bash 只跳过 ask；显式 deny 仍拦截，off 清除，换会话隔离", withProject(async (root) => {
  writeRules(root, {
    rules: [{ id: "deny-deny-cmd", action: "deny", reason: "规则禁止", match: { name: "bash", commandPattern: "\\bdeny\\b" } }],
  });
  const h = setup(root);
  await h.command("bash", "sess-A");
  assert.equal(h.entries.at(-1)!.type, "permission");
  assert.match(h.lastText(), /已临时全开 bash/);

  assert.equal(
    await h.call("bash", { command: "rm -rf /tmp/x" }, sessionCtx("sess-A")),
    undefined,
    "已临时全开 bash：危险 ask 无需界面也直接放行",
  );

  const workflow = confirmCtx("sess-A", false);
  const blockedWorkflow = await h.call("workflow", {}, workflow.ctx);
  assert.equal(blockedWorkflow.block, true, "只开了 bash，workflow 仍要询问");
  assert.equal(workflow.asked, 1);

  const denied = await h.call("bash", { command: "rm -rf deny-this" }, sessionCtx("sess-A"));
  assert.equal(denied.block, true, "显式 deny 不能被临时全开绕过");
  assert.match(denied.reason, /deny-deny-cmd/);

  const otherSession = confirmCtx("sess-B", false);
  const blockedOther = await h.call("bash", { command: "rm -rf /tmp/x" }, otherSession.ctx);
  assert.equal(blockedOther.block, true, "临时全开按会话隔离");
  assert.equal(otherSession.asked, 1);

  await h.command("status", "sess-A");
  assert.match(h.lastText(), /当前会话临时全开：bash/);

  await h.command("off", "sess-A");
  assert.match(h.lastText(), /当前会话临时全开：无/);
  const afterOff = confirmCtx("sess-A", false);
  await h.call("bash", { command: "rm -rf /tmp/x" }, afterOff.ctx);
  assert.equal(afterOff.asked, 1, "off 后恢复询问");

  await h.command("tool workflow", "sess-B");
  const specific = confirmCtx("sess-B", false);
  const wfB = await h.call("workflow", {}, sessionCtx("sess-B"));
  assert.equal(wfB, undefined, "tool <name> 只放行该工具");
  const netB = await h.call("web_fetch", {}, specific.ctx);
  assert.equal(netB.block, true, "同会话其他工具仍询问");
  assert.equal(specific.asked, 1);
}));

test("/permission tool 省略工具名默认临时全开全部 tool（不含 bash），deny 仍优先", withProject(async (root) => {
  writeRules(root, {
    rules: [{ id: "deny-read", action: "deny", reason: "不许 read", match: { name: "read" } }],
  });
  const h = setup(root);
  await h.command("tool", "sess-all");
  assert.match(h.lastText(), /已临时全开全部 tool（不含 bash）/);
  assert.match(h.lastText(), /全部 tool（不含 bash）/);

  assert.equal(await h.call("workflow", {}, sessionCtx("sess-all")), undefined);
  assert.equal(await h.call("web_fetch", {}, sessionCtx("sess-all")), undefined);

  const bash = confirmCtx("sess-all", false);
  const blockedBash = await h.call("bash", { command: "rm -rf /tmp/x" }, bash.ctx);
  assert.equal(blockedBash.block, true, "tool 的全部默认不包含 bash（bash 与 tool 独立）");
  assert.equal(bash.asked, 1);

  const denied = await h.call("read", { path: join(root, "a.txt") }, sessionCtx("sess-all"));
  assert.equal(denied.block, true, "全部 tool 临时全开仍不能绕过 deny");
  assert.match(denied.reason, /deny-read/);

  await h.command("status", "sess-all");
  assert.match(h.lastText(), /全部 tool（不含 bash）/);
  assert.ok(!/已临时全开 bash/.test(h.lastText()));
}));

test("/permission 无参数打开交互菜单：bash、指定工具、状态、关闭、退出", withProject(async (root) => {
  const h = setup(root);
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const steps: Array<(options: string[]) => string | undefined> = [
    (options) => options.find((option) => option.startsWith("bash：")),
    (options) => options.find((option) => option.startsWith("指定工具：")),
    (options) => (options.includes("workflow") ? "workflow" : undefined),
    (options) => options.find((option) => option.startsWith("状态：")),
    (options) => options.find((option) => option.startsWith("关闭：")),
    () => undefined,
  ];
  const ui = {
    select: async (title: string, options: string[]) => {
      selectCalls.push({ title, options: [...options] });
      const step = steps[selectCalls.length - 1];
      return step ? step(options) : undefined;
    },
  };
  await h.command("", "sess-menu", ui);

  assert.equal(selectCalls.length, 6);
  assert.deepEqual(
    selectCalls[0]!.options.map((option) => option.split("：")[0]),
    ["bash", "全部 tool", "指定工具", "状态", "关闭", "退出"],
  );
  assert.match(selectCalls[1]!.title, /当前会话临时全开：bash/);
  const toolOptions = selectCalls[2]!.options;
  assert.ok(toolOptions.includes("workflow"));
  assert.ok(!toolOptions.includes("bash"), "指定工具菜单不重复列 bash");
  assert.match(selectCalls[3]!.title, /bash, workflow/);
  assert.match(selectCalls[5]!.title, /当前会话临时全开：无/);
  assert.deepEqual(h.approvals.list("sess-menu"), []);
  const texts = h.entries.map((entry) => String((entry.data as { text?: unknown }).text ?? ""));
  assert.ok(texts.some((text) => /已临时全开 bash/.test(text)));
  assert.ok(texts.some((text) => /已临时全开 workflow/.test(text)));
  assert.ok(texts.some((text) => /当前会话临时全开：bash, workflow/.test(text)));
  assert.ok(texts.some((text) => /已关闭当前会话的临时全开/.test(text)));
}));

test("/permission 参数校验与补全列出动作 / 工具名", withProject(async (root) => {
  const h = setup(root, ["bash", "workflow", "web_fetch", "read"]);
  const command = h.commands.get("permission")!;
  const complete = (prefix: string) => command.getArgumentCompletions!(prefix);
  assert.deepEqual(complete("").map((item) => item.value), ["bash", "tool", "status", "off"]);
  assert.deepEqual(complete("to").map((item) => item.value), ["tool"]);
  assert.deepEqual(complete("tool ").map((item) => item.value), ["tool read", "tool web_fetch", "tool workflow"]);
  assert.deepEqual(complete("tool wo").map((item) => item.value), ["tool workflow"]);

  const notices: string[] = [];
  const ctx = {
    sessionManager: { getSessionId: () => "sess-args" },
    ui: { notify: (message: string, level?: string) => notices.push(`${level}:${message}`) },
  };
  await command.handler("nope", ctx);
  await command.handler("bash extra", ctx);
  await command.handler("tool a b", ctx);
  assert.equal(notices.length, 3);
  assert.ok(notices.every((notice) => /^warning:用法：/.test(notice)));
  await command.handler("tool bash", ctx);
  assert.equal(notices.length, 4);
  assert.match(notices.at(-1)!, /bash 与 tool 独立/);
  assert.deepEqual(h.approvals.list("sess-args"), []);
}));
