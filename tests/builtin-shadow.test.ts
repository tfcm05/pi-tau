/**
 * 内置命令的 saved shadow（同名已保存 workflow 覆盖内置）必须遵守**内置自己的
 * 位置参数契约**。
 *
 * 目前仅 `/deep-research` 注册为斜杠内置：它把整串 args.trim() 当作 question。
 * shadow 走的是 `parseCommandArgs`（只认 key=value，其余全部塞进 `_`），于是
 * `/deep-research 如何设计限流` 会让脚本拿到 question === undefined——脚本明明
 * 声明了 question 参数，却一次都没收到。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgsContractOf, applyShadowPositionalArgs } from "../src/commands/slash/builtin.js";

test("shadow 的位置参数契约：仅 deep-research 做整串映射", () => {
  assert.deepEqual(
    parseArgsContractOf("deep-research"),
    { kind: "whole-string", primary: "question" },
    "deep-research 的内置实现把 args.trim() 整体当 question",
  );
  assert.equal(parseArgsContractOf("plan"), undefined, "plan 走 /plan，不经斜杠 shadow 表");
  assert.equal(parseArgsContractOf("unknown"), undefined, "未注册名不做位置映射");
});

test("deep-research shadow: 整串（含 = 的主题）必须进 question", () => {
  const parsed: Record<string, unknown> = { _raw: "a=b 且 c=d" };
  applyShadowPositionalArgs("deep-research", parsed, "a=b 且 c=d");
  assert.equal(parsed.question, "a=b 且 c=d", "整串就是 question——含 '=' 也不能被切成 key=value");
});

test("deep-research shadow: 显式 question= 优先于位置映射", () => {
  // rawArgs 里真的带 question=，位置映射才该让路。
  const parsed: Record<string, unknown> = { question: "explicit", _raw: "question=explicit" };
  applyShadowPositionalArgs("deep-research", parsed, "question=explicit");
  assert.equal(parsed.question, "explicit", "用户显式给的值不该被位置映射覆盖");
});

test("未注册名：applyShadowPositionalArgs 是 no-op", () => {
  const parsed: Record<string, unknown> = { _raw: "anything" };
  applyShadowPositionalArgs("not-a-builtin", parsed, "anything");
  assert.deepEqual(parsed, { _raw: "anything" });
});
