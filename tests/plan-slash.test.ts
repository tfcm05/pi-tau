/**
 * /plan 子命令目录：解析、帮助卡、保留字与任务入口不冲突。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAN_COMMAND_ARGUMENT_HINT,
  PLAN_COMMAND_DESCRIPTION,
  planSlashListDescription,
  PLAN_SUBCOMMANDS,
  formatPlanHelp,
  formatPlanUsageLine,
  getPlanArgumentCompletions,
  isPlanSubcommandToken,
  parsePlanSlashArgs,
  type PlanArgumentCompletion,
} from "../src/plan/session/slash.js";

test("empty and help aliases open the help intent", () => {
  assert.equal(parsePlanSlashArgs("").kind, "help");
  assert.equal(parsePlanSlashArgs("help").kind, "help");
  assert.equal(parsePlanSlashArgs("?").kind, "help");
  assert.equal(parsePlanSlashArgs("用法").kind, "help");
});

test("canonical verbs and aliases resolve", () => {
  assert.deepEqual(parsePlanSlashArgs("status"), { kind: "status" });
  assert.deepEqual(parsePlanSlashArgs("st"), { kind: "status" });
  assert.deepEqual(parsePlanSlashArgs("list"), { kind: "list" });
  assert.deepEqual(parsePlanSlashArgs("ls"), { kind: "list" });
  assert.deepEqual(parsePlanSlashArgs("show"), { kind: "show", id: undefined });
  assert.deepEqual(parsePlanSlashArgs("show demo"), { kind: "show", id: "demo" });
  assert.deepEqual(parsePlanSlashArgs("approve"), { kind: "approve", ref: undefined });
  assert.deepEqual(parsePlanSlashArgs("approve demo@3"), { kind: "approve", ref: "demo@3" });
  assert.deepEqual(parsePlanSlashArgs("exit"), { kind: "exit" });
  assert.deepEqual(parsePlanSlashArgs("off"), { kind: "exit" });
  assert.deepEqual(parsePlanSlashArgs("quit"), { kind: "exit" });
});

test("unlock / permission modes", () => {
  assert.deepEqual(parsePlanSlashArgs("unlock"), { kind: "unlock", mode: "toggle" });
  assert.deepEqual(parsePlanSlashArgs("unlock on"), { kind: "unlock", mode: "on" });
  assert.deepEqual(parsePlanSlashArgs("permission off"), { kind: "unlock", mode: "off" });
  assert.deepEqual(parsePlanSlashArgs("PERMISSION ON"), { kind: "unlock", mode: "on" });
});

test("auto-cascade subcommands", () => {
  assert.deepEqual(parsePlanSlashArgs("auto-cascade off"), {
    kind: "auto-cascade",
    mode: "off",
    understandAutoDispatch: false,
  });
  assert.deepEqual(parsePlanSlashArgs("auto-cascade on"), {
    kind: "auto-cascade",
    mode: "on",
    understandAutoDispatch: false,
  });
  assert.deepEqual(parsePlanSlashArgs("auto-cascade on --i-understand-auto-dispatch"), {
    kind: "auto-cascade",
    mode: "on",
    understandAutoDispatch: true,
  });
  assert.deepEqual(parsePlanSlashArgs("cascade-auto on"), {
    kind: "auto-cascade",
    mode: "on",
    understandAutoDispatch: false,
  });
  assert.deepEqual(parsePlanSlashArgs("yolo off"), {
    kind: "auto-cascade",
    mode: "off",
    understandAutoDispatch: false,
  });
  assert.deepEqual(parsePlanSlashArgs("auto-cascade"), {
    kind: "auto-cascade",
    mode: "invalid",
    understandAutoDispatch: false,
  });
});

test("non-reserved first word starts planning with the full task string", () => {
  assert.deepEqual(parsePlanSlashArgs("审计 src/routes"), {
    kind: "start",
    task: "审计 src/routes",
  });
  assert.deepEqual(parsePlanSlashArgs("show-all routes"), {
    kind: "start",
    task: "show-all routes",
  });
  assert.deepEqual(parsePlanSlashArgs("todos"), { kind: "start", task: "todos" });
  assert.deepEqual(parsePlanSlashArgs("todo demo"), { kind: "start", task: "todo demo" });
});

test("catalog is the single source for help rows", () => {
  const help = formatPlanHelp();
  assert.match(help, /规划 —/);
  assert.match(help, /规划模式外批准须 \/plan approve/);
  assert.doesNotMatch(help, /为备份/);
  assert.doesNotMatch(help, /\/plan todos/);
  assert.doesNotMatch(help, /危险/);
  assert.match(help, /自动级联分发/);
  assert.doesNotMatch(help, /每次产物更新后/);
  assert.match(help, /\/plan <任务>/);
  for (const spec of PLAN_SUBCOMMANDS) {
    if (spec.name === "help") continue;
    assert.match(help, new RegExp(`/plan ${spec.name}`));
    assert.ok(help.includes(spec.summary), spec.name);
  }
  assert.match(formatPlanUsageLine(), /status/);
  assert.match(formatPlanUsageLine(), /approve/);
});


test("slash list uses concise description + official argumentHint shape", () => {
  assert.match(PLAN_COMMAND_ARGUMENT_HINT, /unlock \[on\|off\]/);
  assert.match(PLAN_COMMAND_ARGUMENT_HINT, /approve \[id@rev\]/);
  assert.doesNotMatch(PLAN_COMMAND_ARGUMENT_HINT, /todos/);
  assert.match(PLAN_COMMAND_ARGUMENT_HINT, /<任务>/);
  assert.equal(PLAN_COMMAND_DESCRIPTION, "规划");
  assert.equal(planSlashListDescription(), `规划 ${PLAN_COMMAND_ARGUMENT_HINT}`);
  // 一行速查复用同一 hint，避免与输入时说明两套文案
  assert.match(formatPlanUsageLine(), /unlock \[on\|off\]/);
  assert.ok(!formatPlanUsageLine().includes("无参数看子命令"));
});

test("reserved token helper matches aliases", () => {
  assert.equal(isPlanSubcommandToken("exit"), true);
  assert.equal(isPlanSubcommandToken("OFF"), true);
  assert.equal(isPlanSubcommandToken("审计"), false);
  assert.equal(isPlanSubcommandToken("todos"), false);
  assert.equal(isPlanSubcommandToken("todo"), false);
});

test("argument completions: empty prefix lists all canonical subcommands", () => {
  const items = getPlanArgumentCompletions("");
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.value),
    PLAN_SUBCOMMANDS.map((s) => s.name),
  );
  for (const spec of PLAN_SUBCOMMANDS) {
    const row: PlanArgumentCompletion | undefined = items.find((i) => i.value === spec.name);
    assert.ok(row, spec.name);
    assert.equal(row.label, spec.name);
    assert.equal(row.description, spec.summary);
  }
});

test("argument completions: first-token prefix filters canonical names", () => {
  const items = getPlanArgumentCompletions("un");
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.value),
    ["unlock"],
  );
});

test("argument completions: exact unlock without space stays level 1", () => {
  const items = getPlanArgumentCompletions("unlock");
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.value),
    ["unlock"],
  );
});

test("argument completions: unlock + space or second-token prefix → on/off", () => {
  const spaced = getPlanArgumentCompletions("unlock ");
  assert.ok(spaced);
  assert.deepEqual(
    spaced.map((i) => i.value),
    ["unlock on", "unlock off"],
  );
  assert.equal(spaced[0]?.description, "放开限制");
  assert.equal(spaced[1]?.description, "恢复限制");

  const partial = getPlanArgumentCompletions("unlock o");
  assert.ok(partial);
  assert.deepEqual(
    partial.map((i) => i.value),
    ["unlock on", "unlock off"],
  );

  const onOnly = getPlanArgumentCompletions("unlock on");
  assert.ok(onOnly);
  assert.deepEqual(
    onOnly.map((i) => i.value),
    ["unlock on"],
  );
});

test("argument completions: permission alias preserves head token in values", () => {
  const items = getPlanArgumentCompletions("permission ");
  assert.ok(items);
  assert.deepEqual(
    items.map((i) => i.value),
    ["permission on", "permission off"],
  );
});

test("argument completions: free-form task prefix yields no suggestions", () => {
  assert.equal(getPlanArgumentCompletions("审计"), null);
  assert.equal(getPlanArgumentCompletions("show-all"), null);
});

