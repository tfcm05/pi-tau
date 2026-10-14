/**
 * 内置命令的 saved shadow（同名已保存 workflow 覆盖内置）必须遵守**内置自己的
 * 位置参数契约**。
 *
 * 为什么单独成文件：内置命令的四个名字里，`deep-research` 把整串 args.trim() 当作
 * question，而 `multi-perspective` 取第一个词法单元当 topic、其余当 perspectives。
 * shadow 走的是 `parseCommandArgs`（只认 key=value，其余全部塞进 `_`），于是
 * `/deep-research 如何设计限流` 会让脚本拿到 question === undefined——脚本明明
 * 声明了 question 参数，却一次都没收到。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgsContractOf, applyShadowPositionalArgs } from "../src/commands/slash/builtin.js";

test("shadow 的位置参数契约：整串 vs 词法单元，各按内置自己的映射", () => {
  assert.deepEqual(
    parseArgsContractOf("deep-research"),
    { kind: "whole-string", primary: "question" },
    "deep-research 的内置实现把 args.trim() 整体当 question",
  );
  assert.deepEqual(
    parseArgsContractOf("multi-perspective"),
    { kind: "tokenized", primary: "topic", rest: "perspectives" },
    "multi-perspective 的内置实现按词法单元切分",
  );
  assert.equal(parseArgsContractOf("code-review"), undefined, "code-review 的 diff 来自 git 采集，shadow 无法复现，故不做位置映射");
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

test("multi-perspective shadow: 引号感知切分——首个单元是 topic，其余是 perspectives", () => {
  const parsed: Record<string, unknown> = {};
  applyShadowPositionalArgs("multi-perspective", parsed, '"auth flows" security perf');
  assert.equal(parsed.topic, "auth flows", "带引号的单元要当一个整体");
  assert.deepEqual(parsed.perspectives, ["security", "perf"], "其余单元进 rest");
});

test("multi-perspective shadow: 以 key=value 开头视为具名调用，不做位置映射", () => {
  const parsed: Record<string, unknown> = { topic: "from-named" };
  applyShadowPositionalArgs("multi-perspective", parsed, "topic=from-named security");
  assert.equal(parsed.topic, "from-named", "首个单元含 '=' → 具名风格，位置映射不适用");
});
