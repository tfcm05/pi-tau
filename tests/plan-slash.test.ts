/**
 * /plan 子命令目录：解析、帮助卡、保留字与任务入口不冲突。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  PLAN_SUBCOMMANDS,
  formatPlanHelp,
  formatPlanUsageLine,
  isPlanSubcommandToken,
  parsePlanSlashArgs,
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

test("non-reserved first word starts planning with the full task string", () => {
  assert.deepEqual(parsePlanSlashArgs("审计 src/routes"), {
    kind: "start",
    task: "审计 src/routes",
  });
  assert.deepEqual(parsePlanSlashArgs("show-all routes"), {
    kind: "start",
    task: "show-all routes",
  });
});

test("catalog is the single source for help rows", () => {
  const help = formatPlanHelp();
  assert.match(help, /规划分发/);
  assert.match(help, /\/plan <任务>/);
  for (const spec of PLAN_SUBCOMMANDS) {
    if (spec.name === "help") continue;
    assert.match(help, new RegExp(`/plan ${spec.name}`));
    assert.ok(help.includes(spec.summary), spec.name);
  }
  assert.match(formatPlanUsageLine(), /status/);
  assert.match(formatPlanUsageLine(), /approve/);
});

test("reserved token helper matches aliases", () => {
  assert.equal(isPlanSubcommandToken("exit"), true);
  assert.equal(isPlanSubcommandToken("OFF"), true);
  assert.equal(isPlanSubcommandToken("审计"), false);
});
