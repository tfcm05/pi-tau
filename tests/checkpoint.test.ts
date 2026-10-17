/**
 * checkpoint() 的人类交互宿主适配测试——契约 `checkpoint` 声明的 evidence 之一。
 *
 * 覆盖的是「kind + choices + timeoutMs 声明的语义，宿主是否真的照做」：契约与
 * `hashCheckpoint` 早已把三者纳入身份，宿主若只发一个布尔 confirm，
 * 声明与行为就分叉，且这种分叉在任何类型检查下都不会响。
 *
 * 运行：npm run test:unit
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCheckpointConfirm,
  type CheckpointUiContext,
  type UiDialogOptions,
} from "../src/commands/tools/ui-confirm.js";

interface DialogCall {
  primitive: string;
  title: string;
  body: string | string[] | undefined;
  options?: UiDialogOptions;
}

/** 假宿主：三种原语都记录调用，并按需返回固定值或走自定义实现。 */
function fakeCtx(
  replies: {
    confirm?: boolean | undefined | (() => Promise<boolean | undefined>);
    input?: string | undefined | (() => Promise<string | undefined>);
    select?: string | undefined | (() => Promise<string | undefined>);
  } = {},
  drop: Array<"confirm" | "input" | "select"> = [],
) {
  const calls: DialogCall[] = [];
  const ui: NonNullable<CheckpointUiContext["ui"]> = {};
  if (!drop.includes("confirm")) {
    ui.confirm = async (title, message, options) => {
      calls.push({ primitive: "confirm", title, body: message, options });
      return typeof replies.confirm === "function" ? await replies.confirm() : replies.confirm;
    };
  }
  if (!drop.includes("input")) {
    ui.input = async (title, placeholder, options) => {
      calls.push({ primitive: "input", title, body: placeholder, options });
      return typeof replies.input === "function" ? await replies.input() : replies.input;
    };
  }
  if (!drop.includes("select")) {
    ui.select = async (title, options, dialogOptions) => {
      calls.push({ primitive: "select", title, body: options, options: dialogOptions });
      return typeof replies.select === "function" ? await replies.select() : replies.select;
    };
  }
  return { ctx: { hasUI: true, ui } satisfies CheckpointUiContext, calls };
}

test("无 UI 时不提供 confirm，checkpoint 走无头路径", () => {
  assert.equal(createCheckpointConfirm(undefined), undefined);
  assert.equal(createCheckpointConfirm({ hasUI: false, ui: { confirm: async () => true } }), undefined);
  assert.equal(createCheckpointConfirm({ hasUI: true }), undefined, "hasUI 为真但无 ui 对象同样是无头");
});

test("kind confirm（含缺省）落到 ui.confirm，回答原样返回", async () => {
  const { ctx, calls } = fakeCtx({ confirm: false });
  const confirm = createCheckpointConfirm(ctx)!;
  assert.equal(await confirm("继续？", {}), false, "缺省 kind 必须是 confirm");
  assert.equal(await confirm("继续？", { kind: "confirm" }), false);
  assert.deepEqual(
    calls.map((c) => c.primitive),
    ["confirm", "confirm"],
  );
  assert.equal(calls[0]!.body, "继续？", "提问文本必须原样送达——它是给人看的唯一信息");
});

test("kind input 落到 ui.input，并把自由文本返回给脚本", async () => {
  const { ctx, calls } = fakeCtx({ input: "aurora" });
  assert.equal(await createCheckpointConfirm(ctx)!("你的名字？", { kind: "input" }), "aurora");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.primitive, "input");
  assert.equal(calls[0]!.title, "Workflow checkpoint: 你的名字？", "input 没有正文位置，问题必须进标题");
  assert.equal(calls[0]!.body, undefined, "input 第二位置是 placeholder，此处不预填");
});

test("kind select 落到 ui.select，choices 作为选项、选中值返回", async () => {
  const { ctx, calls } = fakeCtx({ select: "B" });
  assert.equal(await createCheckpointConfirm(ctx)!("选一个", { kind: "select", choices: ["A", "B"] }), "B");
  assert.equal(calls[0]!.primitive, "select");
  assert.deepEqual(calls[0]!.body, ["A", "B"]);
  assert.equal(calls[0]!.title, "Workflow checkpoint: 选一个", "select 同样没有正文位置");
});

test("kind select 无 choices 时：有 default 用之，否则 abort；不弹空对话框", async () => {
  const empty = fakeCtx({ select: "A" });
  await assert.rejects(
    () => createCheckpointConfirm(empty.ctx)!("选一个", { kind: "select", choices: [] }),
    /no explicit default/,
  );
  const missing = fakeCtx({ select: "A" });
  await assert.rejects(
    () => createCheckpointConfirm(missing.ctx)!("选一个", { kind: "select" }),
    /no explicit default/,
  );
  assert.equal(await createCheckpointConfirm(missing.ctx)!("选一个", { kind: "select", default: "D" }), "D");
  assert.deepEqual(empty.calls, [], "没有可选项就不该打扰人类");
  assert.deepEqual(missing.calls, []);
});

test("宿主缺对应原语时：有显式 default 用之，否则 abort", async () => {
  const noSelect = fakeCtx({ select: "A" }, ["select"]);
  assert.equal(
    await createCheckpointConfirm(noSelect.ctx)!("选一个", { kind: "select", choices: ["A"], default: "D" }),
    "D",
  );
  const noInput = fakeCtx({ input: "x" }, ["input"]);
  assert.equal(await createCheckpointConfirm(noInput.ctx)!("输入", { kind: "input", default: "D" }), "D");
  const noConfirm = fakeCtx({}, ["confirm"]);
  assert.equal(await createCheckpointConfirm(noConfirm.ctx)!("确认", { default: false }), false);
  await assert.rejects(
    () => createCheckpointConfirm(noConfirm.ctx)!("确认", {}),
    (err: unknown) => err instanceof Error && /no explicit default/.test(err.message),
  );
});

test("取消/超时：有显式 default 用之，否则 fail-closed abort", async () => {
  const cancelled = fakeCtx({ input: undefined });
  assert.equal(
    await createCheckpointConfirm(cancelled.ctx)!("输入", { kind: "input", default: "fallback" }),
    "fallback",
  );
  const timedOut = fakeCtx({ select: undefined });
  assert.equal(
    await createCheckpointConfirm(timedOut.ctx)!("选一个", { kind: "select", choices: ["A"], default: "A" }),
    "A",
  );
  // 未声明 default → abort（不再静默 true）
  const noDefault = fakeCtx({ input: undefined });
  await assert.rejects(
    () => createCheckpointConfirm(noDefault.ctx)!("输入", { kind: "input" }),
    /no explicit default/,
  );
});

test("confirm 取消/超时（undefined）：有显式 default 用之，否则 fail-closed abort", async () => {
  const cancelled = fakeCtx({ confirm: undefined });
  assert.equal(
    await createCheckpointConfirm(cancelled.ctx)!("确认？", { kind: "confirm", default: true }),
    true,
  );
  const noDefault = fakeCtx({ confirm: undefined });
  await assert.rejects(
    () => createCheckpointConfirm(noDefault.ctx)!("确认？", { kind: "confirm" }),
    (err: unknown) =>
      err instanceof Error &&
      err.name === "WorkflowError" &&
      /no explicit default/.test(err.message),
  );
});

test("confirm 的 false 是回答而非缺席，不得被 default 顶掉", async () => {
  const { ctx } = fakeCtx({ confirm: false });
  assert.equal(await createCheckpointConfirm(ctx)!("确认？", { kind: "confirm", default: true }), false);
});

test("timeoutMs 转交给对话框自身超时，未声明则不传", async () => {
  const timed = fakeCtx({ confirm: true });
  await createCheckpointConfirm(timed.ctx)!("确认？", { timeoutMs: 5000 });
  assert.deepEqual(timed.calls[0]!.options, { timeout: 5000 }, "超时交给对话框倒计时，宿主不另起计时器");

  const untimed = fakeCtx({ confirm: true });
  await createCheckpointConfirm(untimed.ctx)!("确认？", {});
  assert.equal(untimed.calls[0]!.options, undefined);

  // 三种 kind 都必须转发 —— 各自漏一处是这类适配最容易犯的错。
  for (const [kind, replies] of [
    ["input", { input: "x" }],
    ["select", { select: "A" }],
  ] as const) {
    const { ctx, calls } = fakeCtx(replies);
    await createCheckpointConfirm(ctx)!("问", { kind, choices: ["A"], timeoutMs: 250 });
    assert.deepEqual(calls[0]!.options, { timeout: 250 }, `kind ${kind} 也要转发超时`);
  }
});
