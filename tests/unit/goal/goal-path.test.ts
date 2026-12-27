/**
 * Goal 链路：一条目标陈述 + 可按需维护的计划文档 + 受限自动续跑。
 *
 * 锁住：带版本快照的当前状态、计划文档的按需读写、完成/阻塞需要证据/原因、
 * agent_before_settle 续跑与防停滞/防上限护栏、分支恢复（active 恢复先暂停）以及
 * 旧格式迁移。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerGoal } from "../../../src/goal/index.js";
import {
  GOAL_ENTRY_TYPE,
  GOAL_MAX_AUTO_TURNS,
  GOAL_MESSAGE_TYPE,
  createGoalSnapshot,
  goalPlanPath,
  type GoalSnapshot,
} from "../../../src/goal/state.js";

const GOAL_ID = "00000000-0000-4000-8000-000000000000";
const STATEMENT = "Ship the release";

type Handler = (event: any, ctx: any) => any;

function makeHost() {
  const entries: Array<{ type: string; customType?: string; data?: any }> = [];
  const sent: Array<{ message: Record<string, any>; options?: Record<string, any> }> = [];
  const handlers = new Map<string, Handler[]>();
  const statuses: Array<string | undefined> = [];
  const notices: Array<{ message: string; level?: string }> = [];
  let tool: any;
  let command: any;

  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: Record<string, any>, options?: Record<string, any>) {
      sent.push({ message, ...(options ? { options } : {}) });
    },
    registerTool(definition: any) {
      tool = definition;
    },
    registerCommand(_name: string, definition: any) {
      command = definition;
    },
  };

  const ctx = (
    branch: unknown[] = [],
    opts: { hasUI?: boolean; mode?: string; idle?: boolean; select?: (title: string, options: string[]) => Promise<string | undefined> } = {},
  ) => {
    let idle = opts.idle ?? true;
    return {
      hasUI: opts.hasUI ?? false,
      mode: opts.mode ?? "rpc",
      isIdle: () => idle,
      setIdle: (next: boolean) => {
        idle = next;
      },
      waitForIdle: async () => undefined,
      ui: {
        notify(message: string, level?: string) {
          notices.push({ message, level });
        },
        setStatus(key: string, text: string | undefined) {
          if (key === "goal") statuses.push(text);
        },
        select: async (title: string, options: string[]) => {
          if (opts.select) return opts.select(title, options);
          return undefined;
        },
      },
      sessionManager: { getSessionId: () => "sess-1", getBranch: () => branch },
    };
  };

  const emit = (event: string, payload: any, context: ReturnType<typeof ctx>) => {
    const list = handlers.get(event) ?? [];
    let result: any;
    for (const handler of list) {
      const r = handler(payload, context);
      if (r !== undefined) result = r;
    }
    return result;
  };

  return {
    pi,
    entries,
    sent,
    handlers,
    statuses,
    notices,
    ctx,
    emit,
    tool: () => tool,
    command: () => command,
  };
}

function withTmp(fn: (cwd: string) => Promise<void> | void) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tau-goal-"));
    try {
      await fn(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

const lastSnapshot = (entries: Array<{ customType?: string; data?: any }>): GoalSnapshot | null => {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.customType === GOAL_ENTRY_TYPE) return entries[i]!.data as GoalSnapshot | null;
  }
  return null;
};

test("/goal <目标> 记录 v1 快照并触发隐藏提醒回合，不强制计划文档", withTmp(async (cwd) => {
  const h = makeHost();
  registerGoal(h.pi as never, { getCwd: () => cwd });
  const ctx = h.ctx();
  await h.command().handler(STATEMENT, ctx);

  const data = lastSnapshot(h.entries)!;
  assert.equal(data.v, 1);
  assert.equal(data.status, "active");
  assert.equal(data.objective, STATEMENT);
  assert.equal(data.autoTurns, 0);
  assert.equal(data.turns, 0);
  assert.equal(data.revision, 1);
  assert.match(data.goalId, /^[0-9a-f-]{36}$/);
  assert.equal(existsSync(goalPlanPath(cwd, data.goalId)), false, "计划文档不是必须的，/goal 不应替模型写");

  const sent = h.sent.at(-1)!;
  assert.equal(sent.message.customType, GOAL_MESSAGE_TYPE);
  assert.equal(sent.message.display, false);
  assert.equal(sent.options?.triggerTurn, true);
  assert.match(sent.message.content, /<goal /);
  assert.match(sent.message.content, new RegExp(STATEMENT));
  assert.match(sent.message.content, /permission 规则组/);
  assert.ok(h.statuses.includes(`goal: active (turn 0)`));

  // 同一会话已有活跃 Goal 时不替换。
  const before = lastSnapshot(h.entries);
  await h.command().handler("Another objective", h.ctx());
  assert.equal(lastSnapshot(h.entries), before);
  assert.match(h.notices.at(-1)!.message, /已有一个 Goal/);
}));

test("goal 工具：read/write 计划文档，complete/blocked 需要证据/原因", withTmp(async (cwd) => {
  const h = makeHost();
  registerGoal(h.pi as never, { getCwd: () => cwd });
  const ctx = h.ctx();
  const tool = () => h.tool();
  const run = (input: unknown, context = ctx) => tool().execute("id", input, undefined, undefined, context);

  await assert.rejects(async () => run({ action: "read" }), /No active Goal/);
  await h.command().handler(STATEMENT, ctx);
  const id = lastSnapshot(h.entries)!.goalId;

  const none = await run({ action: "read" }) as { content: { text: string }[] };
  assert.match(none.content[0]!.text, /尚未写计划文档|还没有计划文档/);

  await run({ action: "write", plan: "# Ship\n\n- [ ] tag\n" });
  const planPath = join(cwd, ".pi", "goals", id, "plan.md");
  assert.equal(readFileSync(planPath, "utf8"), "# Ship\n\n- [ ] tag\n");
  assert.equal(readdirSync(join(cwd, ".pi", "goals", id)).some((f) => f.endsWith(".tmp")), false, "写入应原子完成");

  const readBack = await run({ action: "read" }) as { content: { text: string }[] };
  assert.match(readBack.content[0]!.text, /tag/);
  assert.ok(readBack.content[0]!.text.includes(STATEMENT));

  await assert.rejects(async () => run({ action: "complete", evidence: "  " }), /evidence/);
  const done = await run({ action: "complete", evidence: "npm test 退出 0" }) as { content: { text: string }[] };
  assert.match(done.content[0]!.text, /complete/);
  let snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "complete");
  assert.equal(snap.evidence, "npm test 退出 0");
  assert.ok(h.statuses.some((s) => s === "goal: complete"));

  await assert.rejects(async () => run({ action: "write", plan: "x" }), /not active/);
  await assert.rejects(async () => run({ action: "blocked", reason: "x" }), /not active/);

  // 完成后的新 /goal 可直接开始新目标；旧计划文档保留。
  await h.command().handler("Next objective", h.ctx());
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "active");
  assert.equal(snap.objective, "Next objective");

  const blockedReason = "缺少外部 API 凭证，需要用户提供";
  await assert.rejects(async () => run({ action: "blocked", reason: "" }), /reason/);
  await run({ action: "blocked", reason: blockedReason });
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "blocked");
  assert.equal(snap.reason, blockedReason);
  assert.ok(h.statuses.some((s) => s?.startsWith("goal: blocked")));

  // blocked 后读仍可用，写不可用；/goal resume 清掉原因并触发新回合。
  const pausedRead = await run({ action: "read" }) as { content: { text: string }[] };
  assert.match(pausedRead.content[0]!.text, /blocked/);
  await assert.rejects(async () => run({ action: "write", plan: "x" }), /not active/);

  h.sent.length = 0;
  await h.command().handler("resume", h.ctx());
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "active");
  assert.equal(snap.reason, undefined);
  assert.equal(snap.autoTurns, 0);
  assert.equal(h.sent.at(-1)!.options?.triggerTurn, true);

  await h.command().handler("pause", h.ctx());
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  assert.equal(snap.reason, "用户暂停");

  await h.command().handler("stop", h.ctx());
  assert.equal(lastSnapshot(h.entries), null);
  assert.equal(h.statuses.at(-1), undefined);
  await assert.rejects(async () => run({ action: "read" }), /No active Goal/);
}));

test("agent_before_settle：active 续跑一轮；无进展/中断/错误/上限都会暂停", withTmp(async (cwd) => {
  const h = makeHost();
  registerGoal(h.pi as never, { getCwd: () => cwd });
  let ctx = h.ctx();
  await h.command().handler(STATEMENT, ctx);

  // 初始回合有工具活动：续跑一次（隐藏消息、turn/autoTurns 递增）。
  h.emit("agent_start", { type: "agent_start" }, ctx);
  h.emit("tool_execution_start", { toolName: "read", args: {} }, ctx);
  let res = h.emit(
    "agent_before_settle",
    { type: "agent_before_settle", entries: [], outcome: "completed", context: { pendingMessages: [] } },
    ctx,
  );
  assert.equal(res.continue, true);
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].type, "custom_message");
  assert.equal(res.entries[0].customType, GOAL_MESSAGE_TYPE);
  assert.equal(res.entries[0].display, false);
  assert.match(res.entries[0].content, /<goal /);
  let snap = lastSnapshot(h.entries)!;
  assert.equal(snap.turns, 1);
  assert.equal(snap.autoTurns, 1);
  assert.ok(h.statuses.includes("goal: active (turn 1)"));

  // 自动续跑回合没有工具活动 → stalled 暂停，不再续跑。
  res = h.emit(
    "agent_before_settle",
    { type: "agent_before_settle", entries: [], outcome: "completed", context: { pendingMessages: [] } },
    ctx,
  );
  assert.equal(res, undefined);
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  assert.match(snap.reason ?? "", /无进展/);

  // 重置：重新开始，验证 aborted / error / pending / 自动回合上限。
  await h.command().handler("stop", h.ctx());
  await h.command().handler(STATEMENT, ctx);
  h.emit("agent_start", { type: "agent_start" }, ctx);

  res = h.emit(
    "agent_before_settle",
    { type: "agent_before_settle", entries: [], outcome: "aborted", context: { pendingMessages: [] } },
    ctx,
  );
  assert.equal(res, undefined);
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  assert.match(snap.reason ?? "", /中断/);

  await h.command().handler("resume", h.ctx());
  h.emit("agent_start", { type: "agent_start" }, ctx);
  res = h.emit(
    "agent_before_settle",
    { type: "agent_before_settle", entries: [], outcome: "error", context: { pendingMessages: [] } },
    ctx,
  );
  assert.equal(res, undefined);
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  assert.match(snap.reason ?? "", /错误/);

  await h.command().handler("resume", h.ctx());
  h.emit("agent_start", { type: "agent_start" }, ctx);
  h.emit("tool_execution_start", { toolName: "bash", args: {} }, ctx);
  res = h.emit(
    "agent_before_settle",
    {
      type: "agent_before_settle",
      entries: [],
      outcome: "completed",
      context: { pendingMessages: [{ role: "user", content: "先等一下" }] },
    },
    ctx,
  );
  assert.equal(res, undefined, "有排队用户消息时先让用户回合跑");
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "active");
  assert.equal(snap.autoTurns, 0);

  // 自动回合上限：每轮都有工具进展，但到 25 次后暂停。
  for (let i = 0; i < GOAL_MAX_AUTO_TURNS; i++) {
    h.emit("tool_execution_start", { toolName: "read", args: {} }, ctx);
    res = h.emit(
      "agent_before_settle",
      { type: "agent_before_settle", entries: [], outcome: "completed", context: { pendingMessages: [] } },
      ctx,
    );
    assert.equal(res?.continue, true, `第 ${i + 1} 轮应续跑`);
  }
  h.emit("tool_execution_start", { toolName: "read", args: {} }, ctx);
  res = h.emit(
    "agent_before_settle",
    { type: "agent_before_settle", entries: [], outcome: "completed", context: { pendingMessages: [] } },
    ctx,
  );
  assert.equal(res, undefined);
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  assert.match(snap.reason ?? "", /上限/);

  // agent_settled 安全网：active 若意外落到 settle 也会暂停。
  await h.command().handler("resume", h.ctx());
  h.emit("agent_start", { type: "agent_start" }, h.ctx());
  h.emit("agent_settled", { type: "agent_settled", aborted: true }, h.ctx());
  snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "paused");
  void ctx;
}));

test("分支恢复：最后一条 tau-goal 快照为准，active 恢复成 paused；旧格式迁移且不再按 sessionId 丢弃", withTmp(async (cwd) => {
  const h = makeHost();
  const restore = registerGoal(h.pi as never, { getCwd: () => cwd });
  const snapshot = { ...createGoalSnapshot(STATEMENT), revision: 3 };
  const ctx = h.ctx([{ type: "custom", customType: GOAL_ENTRY_TYPE, data: snapshot }]);
  restore(ctx as never);
  assert.ok(h.statuses.includes("goal: paused (会话恢复，使用 /goal resume 继续)"));

  await h.command().handler("status", h.ctx());
  const status = h.entries.at(-1)!;
  assert.equal(status.customType, "goal");
  assert.match(status.data.text, /Ship the release/);
  assert.match(status.data.text, /已暂停/);

  // 面板：paused 提供继续/退出/返回；选择继续会触发回合。
  let actions: string[] = [];
  const uiCtx = h.ctx([], {
    hasUI: true,
    select: async (_title, options) => {
      actions = options;
      return "继续 Goal";
    },
  });
  await h.command().handler("", uiCtx);
  assert.deepEqual(actions, ["继续 Goal", "退出 Goal", "返回"]);
  assert.equal(lastSnapshot(h.entries)!.status, "active");
  assert.equal(h.sent.at(-1)!.options?.triggerTurn, true);

  // session_tree 分支切换：只认当前分支最后一条；null 表示退出；旧格式迁移。
  const tree = h.handlers.get("session_tree")![0]!;
  tree({}, h.ctx([{ type: "custom", customType: GOAL_ENTRY_TYPE, data: snapshot }]));
  assert.equal(h.statuses.at(-1), "goal: paused (会话恢复，使用 /goal resume 继续)");

  tree({}, h.ctx([
    { type: "custom", customType: GOAL_ENTRY_TYPE, data: snapshot },
    { type: "custom", customType: GOAL_ENTRY_TYPE, data: null },
  ]));
  assert.equal(h.statuses.at(-1), undefined);
  await assert.rejects(
    async () => h.tool().execute("id", { action: "read" }, undefined, undefined, h.ctx()),
    /No active Goal/,
  );

  // 旧格式（带别的 sessionId）按分支恢复，迁移成 v1；fork 也可继承。
  tree({}, h.ctx([{ type: "custom", customType: "tau-goal", data: { id: GOAL_ID, sessionId: "other", statement: "Legacy" } }]));
  assert.equal(h.statuses.at(-1), "goal: paused (会话恢复，使用 /goal resume 继续)");
  await h.command().handler("status", h.ctx());
  assert.match(h.entries.at(-1)!.data.text, /Legacy/);

  // 缺目标陈述的坏条目保守视为没有 Goal。
  tree({}, h.ctx([{ type: "custom", customType: "tau-goal", data: { id: GOAL_ID, sessionId: "sess-1" } }]));
  assert.equal(h.statuses.at(-1), undefined);
}));

test("compact 后补发 Goal 提醒；没有 Goal 时工具拒绝", withTmp(async (cwd) => {
  const h = makeHost();
  registerGoal(h.pi as never, { getCwd: () => cwd });
  const ctx = h.ctx();
  h.sent.length = 0;
  h.emit("session_compact", { type: "session_compact" }, ctx);
  assert.equal(h.sent.length, 0);

  await h.command().handler(STATEMENT, ctx);
  h.sent.length = 0;
  h.emit("session_compact", { type: "session_compact" }, ctx);
  assert.equal(h.sent.at(-1)!.message.customType, GOAL_MESSAGE_TYPE);
  assert.equal(h.sent.at(-1)!.options?.triggerTurn, false);
  assert.match(h.sent.at(-1)!.message.content, new RegExp(STATEMENT));

  const snap = lastSnapshot(h.entries)!;
  assert.equal(snap.status, "active");
}));
