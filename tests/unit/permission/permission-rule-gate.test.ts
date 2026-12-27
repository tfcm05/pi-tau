/**
 * 主会话规则钩子：默认放行，被 `ask` 规则点名的（workflow / 网络 / 危险命令）才问；
 * 任意工具的询问可选“本次”，在当前会话临时全批准当前工具。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DANGEROUS_COMMAND_OPTIONS } from "../../../src/permission/dangerous-command.js";
import { DEFAULT_RULES } from "../../../src/permission/default-rules.js";
import {
  paginatePermissionDetail,
  PERMISSION_DETAIL_MAX_CHARS,
  PERMISSION_DETAIL_PAGE_CHARS,
  registerRuleGate,
  ruleTargetFor,
  summarizePermissionDetail,
} from "../../../src/permission/rule-gate.js";
import { evaluateRules } from "../../../src/permission/rules/engine.js";

type Handler = (event: any, ctx: any) => Promise<any>;

function mount(cwd: string) {
  const handlers: Handler[] = [];
  const pi = { on: (_e: string, h: Handler) => { handlers.push(h); return () => {}; } } as never;
  registerRuleGate(pi, { getCwd: () => cwd });
  return (toolName: string, input: Record<string, unknown> = {}, ctx?: unknown) =>
    handlers[0]!({ toolName, input }, ctx ?? { hasUI: false });
}

/** 可交互的假 ctx：记录问了几次，并给固定答案。 */
function uiCtx(answer: boolean) {
  let asked = 0;
  return {
    ctx: { hasUI: true, ui: { confirm: async () => { asked++; return answer; } } },
    get asked() { return asked; },
  };
}

function withProject(fn: (root: string) => Promise<void>) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "ptau-gate-"));
    try { await fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
  };
}

function writeRules(root: string, content: unknown) {
  const dir = join(root, ".pi", "permission", "rules");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "rules.json"), JSON.stringify(content), "utf8");
}

test("默认放行：普通工具不问用户，直接跑", withProject(async (root) => {
  const call = mount(root);
  const ui = uiCtx(true);
  const r = await call("read", { path: join(root, "a.txt") }, ui.ctx);
  assert.equal(r, undefined, "read 没有规则命中 → 放行");
  assert.equal(ui.asked, 0, "不该问用户");
}));

test("workflow 工具被内置规则点名 → 问一句；答 yes 放行、答 no 阻止", withProject(async (root) => {
  const call = mount(root);
  const yes = uiCtx(true);
  assert.equal(await call("workflow", {}, yes.ctx), undefined);
  assert.equal(yes.asked, 1, "应问用户一句");
  const no = uiCtx(false);
  const blocked = await call("workflow", {}, no.ctx);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /用户拒绝/);
}));

test("没有界面可问 → ask 按拒绝处理，绝不默认放行", withProject(async (root) => {
  const call = mount(root);
  const r = await call("workflow", {});
  assert.equal(r.block, true);
  assert.match(r.reason, /没有界面/);
}));

test("网络命令被点名 → 问；普通命令不问", withProject(async (root) => {
  const call = mount(root);
  const ui = uiCtx(true);
  assert.equal(await call("bash", { command: "ls -la" }, ui.ctx), undefined);
  assert.equal(ui.asked, 0, "ls 不该被问");
  await call("bash", { command: "curl https://example.com" }, ui.ctx);
  assert.equal(ui.asked, 1, "curl 应该被问");
}));

test("危险命令被点名 → 问", withProject(async (root) => {
  const call = mount(root);
  const ui = uiCtx(true);
  await call("bash", { command: "rm -rf /tmp/x" }, ui.ctx);
  assert.equal(ui.asked, 1, "rm -rf 应该被问");
  const gitPushUi = uiCtx(true);
  await call("bash", { command: "git push --force origin main" }, gitPushUi.ctx);
  assert.equal(gitPushUi.asked, 1, "强推应该被问");
}));

test("用户写 allow 能放开被点名的东西（workflow 不再问）", withProject(async (root) => {
  writeRules(root, { rules: [{ id: "w", match: { name: "workflow" }, action: "allow" }] });
  const call = mount(root);
  const ui = uiCtx(true);
  assert.equal(await call("workflow", {}, ui.ctx), undefined);
  assert.equal(ui.asked, 0, "allow 应压过内置 ask");
}));

test("用户写 deny 彻底关掉", withProject(async (root) => {
  writeRules(root, { rules: [{ id: "w-no", match: { name: "workflow" }, action: "deny", reason: "别用" }] });
  const call = mount(root);
  const r = await call("workflow", {}, uiCtx(true).ctx);
  assert.equal(r.block, true);
  assert.match(r.reason, /w-no/);
  assert.match(r.reason, /别用/);
}));

test("内置规则覆盖 workflow / workflow_control / 网络 / 危险命令；worktree 不重复点名", () => {
  const target = (name: string, extra: Record<string, unknown> = {}) =>
    ruleTargetFor(name, extra, "/proj");
  const asks = (name: string, extra: Record<string, unknown> = {}) =>
    evaluateRules(DEFAULT_RULES, target(name, extra)).action;

  assert.equal(asks("workflow"), "ask");
  assert.equal(asks("workflow_control"), "ask");
  assert.equal(asks("worktree"), "default", "worktree 工具内部已有独立确认，默认规则不再重复询问");
  assert.equal(asks("web_fetch"), "ask");
  assert.equal(asks("bash", { command: "wget https://x" }), "ask");
  assert.equal(asks("bash", { command: "rm -rf build" }), "ask");
  assert.equal(asks("bash", { command: "chmod 777 x" }), "ask");
  assert.equal(asks("bash", { command: "echo x | bash" }), "ask");
  // 普通调用不被点名
  assert.equal(asks("read", { path: "/proj/a.ts" }), "default");
  assert.equal(asks("edit", { path: "/proj/a.ts" }), "default");
  assert.equal(asks("bash", { command: "ls -la" }), "default");
  assert.equal(asks("bash", { command: "git status" }), "default");
});

test("主会话有自己的规则组 main：该组规则生效，别的组不生效，不带组的两边都生效", withProject(async (root) => {
  writeRules(root, {
    rules: [
      { id: "main-deny", action: "deny", match: { name: "read" }, reason: "主会话不许读" },
      { id: "other-deny", action: "deny", match: { name: "write" } },
      { id: "ungrouped-deny", action: "deny", match: { name: "edit" } },
    ],
    groups: [
      { name: "main", rules: ["main-deny"] },
      { name: "research", rules: ["other-deny"] },
    ],
  });
  const call = mount(root);

  // main 组里的规则对主会话生效
  const readBlocked = await call("read", { path: join(root, "a.txt") });
  assert.equal(readBlocked.block, true, "main 组的 deny 应拦住主会话");
  assert.match(readBlocked.reason, /main-deny/);

  // 别的组的规则对主会话不生效
  const writeOk = await call("write", { path: join(root, "b.txt") });
  assert.equal(writeOk, undefined, "research 组的规则不该管主会话");

  // 不带组的规则对主会话照旧生效
  const editBlocked = await call("edit", { path: join(root, "c.txt") });
  assert.equal(editBlocked.block, true, "不带组的规则应始终生效");
  assert.match(editBlocked.reason, /ungrouped-deny/);
}));

test("main 组不存在时主会话走 default（第一个非 main 组）", withProject(async (root) => {
  writeRules(root, {
    rules: [
      { id: "research-deny", action: "deny", match: { name: "read" }, reason: "默认组不许读" },
      { id: "later-deny", action: "deny", match: { name: "write" } },
      { id: "ungrouped-deny", action: "deny", match: { name: "edit" } },
    ],
    groups: [
      { name: "research", rules: ["research-deny"] },
      { name: "later", rules: ["later-deny"] },
    ],
  });
  const call = mount(root);
  const readBlocked = await call("read", { path: join(root, "a.txt") });
  assert.equal(readBlocked.block, true);
  assert.match(readBlocked.reason, /research-deny/);
  assert.equal(await call("write", { path: join(root, "b.txt") }), undefined, "后续组的规则不生效");
  const editBlocked = await call("edit", { path: join(root, "c.txt") });
  assert.equal(editBlocked.block, true);
  assert.match(editBlocked.reason, /ungrouped-deny/);
}));

/** 可选择“本次/拒绝”的假 ctx，带 sessionId 以测试会话级临时允许。 */
function selectUi(choice: string | undefined, confirmAnswer = false, sessionId = "session-1") {
  let selects = 0;
  let confirms = 0;
  return {
    ctx: {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        select: async (_title: string, options: string[]) => {
          selects++;
          if (choice === undefined) return undefined;
          return options.includes(choice) ? choice : options[0];
        },
        confirm: async () => { confirms++; return confirmAnswer; },
      },
    },
    get selects() { return selects; },
    get confirms() { return confirms; },
  };
}

test("选“本次”在当前会话内临时允许整个 bash 工具（所有命令），不写规则文件；换会话仍询问", withProject(async (root) => {
  const call = mount(root);
  const first = selectUi("本次", false, "sess-A");
  assert.equal(await call("bash", { command: "rm -rf build" }, first.ctx), undefined);
  assert.equal(first.selects, 1);
  assert.equal(first.confirms, 0);
  assert.equal(existsSync(join(root, ".pi", "permission", "rules", "rules.json")), false, "本次不应写入规则文件");

  // 不再受命令类别或项目路径限制：网络命令、危险命令、项目外路径都直接放行。
  for (const command of ["rm a.txt", "rm /etc/passwd", "curl https://example.com", "git push --force origin main"]) {
    const later = selectUi(undefined, false, "sess-A");
    assert.equal(await call("bash", { command }, later.ctx), undefined, `${command} 应被本次 bash 全开覆盖`);
    assert.equal(later.selects, 0, "同会话内不再弹 select");
    assert.equal(later.confirms, 0, "同会话内不再弹 confirm");
  }
  assert.equal(
    await call("bash", { command: "curl https://example.com" }, { hasUI: false, sessionManager: { getSessionId: () => "sess-A" } }),
    undefined,
    "已批准后同会话无需 UI 也不再询问",
  );

  const otherSession = selectUi("拒绝", false, "sess-B");
  const blocked = await call("bash", { command: "rm a.txt" }, otherSession.ctx);
  assert.equal(blocked.block, true);
  assert.equal(otherSession.selects, 1, "新会话应重新询问");
  assert.equal(existsSync(join(root, ".pi", "permission", "rules", "rules.json")), false, "始终不应写入规则文件");
}));

test("选“本次”对其它工具按工具名临时全批准；不同工具仍各自询问", withProject(async (root) => {
  const call = mount(root);
  const first = selectUi("本次", false, "sess-T");
  assert.equal(await call("workflow", {}, first.ctx), undefined);
  assert.equal(first.selects, 1);
  assert.equal(first.confirms, 0);

  const second = selectUi(undefined, false, "sess-T");
  assert.equal(await call("workflow", {}, second.ctx), undefined);
  assert.equal(second.selects, 0, "同会话内同一工具不再弹 select");

  const otherTool = selectUi("拒绝", false, "sess-T");
  const blocked = await call("web_fetch", {}, otherTool.ctx);
  assert.equal(blocked.block, true);
  assert.equal(otherTool.selects, 1, "全批准 workflow 不应放行 web_fetch");

  const otherSession = selectUi("拒绝", false, "sess-U");
  const blockedOther = await call("workflow", {}, otherSession.ctx);
  assert.equal(blockedOther.block, true);
  assert.equal(otherSession.selects, 1, "新会话应重新询问");
}));

test("选“本次”对 tool 规则是全批准整个工具（包括带路径条件的询问）", withProject(async (root) => {
  writeRules(root, {
    rules: [{ id: "ask-read-secret", action: "ask", match: { name: "read", path: "**/secret.txt" } }],
  });
  const call = mount(root);
  const first = selectUi("本次", false, "sess-R");
  assert.equal(await call("read", { path: join(root, "secret.txt") }, first.ctx), undefined);
  assert.equal(first.selects, 1);
  const second = selectUi(undefined, false, "sess-R");
  assert.equal(await call("read", { path: join(root, "secret.txt") }, second.ctx), undefined);
  assert.equal(second.selects, 0, "同会话内整个 read 工具已全批准");
}));

test("本次 bash 全开不压过显式 deny", withProject(async (root) => {
  writeRules(root, {
    rules: [{ id: "deny-curl", action: "deny", reason: "禁止联网", match: { name: "bash", commandPattern: "\\bcurl\\b" } }],
  });
  const call = mount(root);
  const allow = selectUi("本次", false, "sess-A");
  assert.equal(await call("bash", { command: "rm -rf build" }, allow.ctx), undefined);
  const blocked = await call("bash", { command: "curl https://example.com" }, selectUi(undefined, false, "sess-A").ctx);
  assert.equal(blocked.block, true, "显式 deny 必须优先于本次 bash 全开");
  assert.match(blocked.reason, /deny-curl/);
}));

test("选拒绝会阻止；需要固定时手写项目 allow 规则即可生效", withProject(async (root) => {
  const call = mount(root);
  const denyUi = selectUi("拒绝");
  const blocked = await call("bash", { command: "rm a.txt" }, denyUi.ctx);
  assert.equal(blocked.block, true);
  assert.equal(denyUi.selects, 1);

  writeRules(root, {
    rules: [{
      id: "manual-project-allow-rm",
      action: "allow",
      reason: "项目内允许 rm",
      match: { name: "bash", commandPattern: "\\brm\\b", commandOptions: DANGEROUS_COMMAND_OPTIONS, commandPaths: ["{project}/**"] },
    }],
  });
  const manual = selectUi(undefined);
  assert.equal(await call("bash", { command: "rm a.txt" }, manual.ctx), undefined, "手写 allow 规则应自动放行");
  assert.equal(manual.selects, 0);
  assert.equal(manual.confirms, 0);
}));

test("session_start / session_shutdown 清理本次临时允许", withProject(async (root) => {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
  } as never;
  registerRuleGate(pi, { getCwd: () => root });
  const call = (input: Record<string, unknown>, ctx: unknown) =>
    handlers.get("tool_call")![0]!({ toolName: "bash", input }, ctx);
  const fireSessionEvent = async (event: string) => {
    for (const handler of handlers.get(event) ?? []) await handler({}, {});
  };

  const first = selectUi("本次", false, "sess-A");
  assert.equal(await call({ command: "rm a.txt" }, first.ctx), undefined);
  await fireSessionEvent("session_start");
  const afterStart = selectUi("拒绝", false, "sess-A");
  const blockedStart = await call({ command: "rm a.txt" }, afterStart.ctx);
  assert.equal(blockedStart.block, true);
  assert.equal(afterStart.selects, 1, "session_start 后同一 session id 也要重新询问");

  const again = selectUi("本次", false, "sess-A");
  assert.equal(await call({ command: "rm b.txt" }, again.ctx), undefined);
  await fireSessionEvent("session_shutdown");
  const afterShutdown = selectUi("拒绝", false, "sess-A");
  const blockedShutdown = await call({ command: "rm b.txt" }, afterShutdown.ctx);
  assert.equal(blockedShutdown.block, true);
  assert.equal(afterShutdown.selects, 1, "session_shutdown 后同一 session id 也要重新询问");
}));

/** 记录每次 select 的标题/选项，并按给定顺序回答；不在选项里的回答按取消处理。 */
function scriptedSelectUi(answers: Array<string | undefined>, sessionId = "session-scripted") {
  const calls: Array<{ title: string; options: string[] }> = [];
  let index = 0;
  return {
    ctx: {
      hasUI: true,
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        select: async (title: string, options: string[]) => {
          calls.push({ title, options: [...options] });
          const answer = answers[index++];
          return typeof answer === "string" && options.includes(answer) ? answer : undefined;
        },
        confirm: async () => false,
      },
    },
    calls,
  };
}

test("过长 bash 命令的摘要会截断，分页查看保留完整内容", () => {
  const command = Array.from({ length: 12 }, (_, i) => `echo line-${i + 1}-${"x".repeat(30)}`).join("\n");
  const summary = summarizePermissionDetail(command);
  assert.equal(summary.truncated, true);
  assert.match(summary.text, /已截断/);
  assert.ok(summary.text.includes(`${command.length} 字符`));
  assert.ok(summary.text.includes("12 行"));
  assert.ok(summary.text.includes("echo line-1-"));
  assert.ok(!summary.text.includes("echo line-12-"), "截断后的摘要不应含末尾长行");

  const single = "a".repeat(PERMISSION_DETAIL_MAX_CHARS + 30);
  const singleSummary = summarizePermissionDetail(single);
  assert.equal(singleSummary.truncated, true);
  assert.ok(singleSummary.text.startsWith("a".repeat(100)));
  assert.ok(!singleSummary.text.includes("a".repeat(PERMISSION_DETAIL_MAX_CHARS + 1)));

  const shortSummary = summarizePermissionDetail("echo hi");
  assert.equal(shortSummary.truncated, false);
  assert.equal(shortSummary.text, "echo hi");

  const pages = paginatePermissionDetail(command, PERMISSION_DETAIL_PAGE_CHARS, 5);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(""), command, "分页只是切片，不能丢内容");
});

test("过长 bash 的 ask 询问截断显示，选“查看详情”翻页后回到同一询问", withProject(async (root) => {
  writeRules(root, {
    rules: [{ id: "ask-bash", action: "ask", reason: "长命令需确认", match: { name: "bash" } }],
  });
  const call = mount(root);
  const command = Array.from({ length: 12 }, (_, i) => `echo line-${i + 1}-${"x".repeat(30)}`).join("\n");
  const scripted = scriptedSelectUi(["查看详情", "下一页", "返回", "拒绝"], "sess-L");
  const blocked = await call("bash", { command }, scripted.ctx);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /用户拒绝/);
  assert.equal(scripted.calls.length, 4);

  const permissionPrompt = scripted.calls[0]!;
  assert.match(permissionPrompt.title, /允许 bash？/);
  assert.match(permissionPrompt.title, /已截断/);
  assert.ok(permissionPrompt.title.includes(`${command.length} 字符`));
  assert.ok(!permissionPrompt.title.includes("echo line-12-"));
  assert.deepEqual(permissionPrompt.options, ["本次", "查看详情", "拒绝"]);

  const page1 = scripted.calls[1]!;
  assert.match(page1.title, /完整命令（第 1\/2 页）/);
  assert.ok(page1.title.includes("echo line-1-"));
  assert.ok(!page1.title.includes("echo line-12-"));
  assert.deepEqual(page1.options, ["下一页", "返回"]);

  const page2 = scripted.calls[2]!;
  assert.match(page2.title, /完整命令（第 2\/2 页）/);
  assert.ok(page2.title.includes("echo line-12-"));
  assert.deepEqual(page2.options, ["上一页", "返回"]);

  assert.deepEqual(scripted.calls[3]!.options, ["本次", "查看详情", "拒绝"], "查看完必须回到询问，不能直接放行");

  const shortScripted = scriptedSelectUi(["本次"], "sess-S");
  assert.equal(await call("bash", { command: "echo short" }, shortScripted.ctx), undefined);
  assert.deepEqual(shortScripted.calls[0]!.options, ["本次", "拒绝"], "短命令不额外占选项");
}));
