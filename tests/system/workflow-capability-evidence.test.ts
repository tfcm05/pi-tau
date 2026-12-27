/**
 * 契约行为证据指针的校验器——fork 裁剪时连消费者一起删掉的那一层。
 *
 * `WORKFLOW_CAPABILITY_DEFINITION` 的每条能力都带 `behaviorEvidence`，声明
 * 「这条能力由哪个测试文件守住」。上游把这个字段喂给 `workflow-release-gate.ts`
 * 与 `workflow-authoring-coverage.ts` 两个校验器；fork 裁剪删掉了这两个文件，
 * 只留下字段本身——于是它变成**只写不读的死数据**：指针可以随便悬空，没有任何
 * 东西会红。
 *
 * 实测过：fork 裁剪前留下的 13 个被引用测试文件里，有 10 个已随 `tests/` 一起
 * 删除，39 条指针指向不存在的文件，而整套测试依然全绿。这个文件把「声明了就要
 * 有证据」重新变成可执行的不变式。
 *
 * 这层只做**存在性**校验，不假装能证明语义充分性：一个文件存在不代表它真覆盖了
 * 那条能力。语义面由各能力自己的行为测试守（本套件不重复它们的断言）。
 * 未知/无覆盖的能力必须显式列进 `PENDING_BEHAVIOR_EVIDENCE` 并写明原因——
 * 沉默的空白正是这个字段当初腐坏的方式。
 *
 * 运行：npm run test:system
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WORKFLOW_CAPABILITY_DEFINITION } from "../../src/workflow/contract/contract.js";

const ROOT = process.cwd();

function evidenceOf(capability: { behaviorEvidence: readonly string[] }): readonly string[] {
  return capability.behaviorEvidence;
}

/**
 * 尚未有行为证据的能力：id → 原因。
 *
 * 这个表必须只减不增。往里面加条目等于承认某条能力没有测试守着，那应该先去补
 * 测试，而不是先补一行豁免。
 */
const PENDING_BEHAVIOR_EVIDENCE: Readonly<Record<string, string>> = {};
test("每条能力都声明了行为证据，没有空的 evidence 列表", () => {
  const empty = WORKFLOW_CAPABILITY_DEFINITION.capabilities
    .filter((capability) => evidenceOf(capability).length === 0)
    .map((capability) => capability.id);

  assert.deepEqual(
    empty,
    [],
    `这些能力声明了 behaviorEvidence 字段却一个指针都没给；要么补证据，要么把 id 列进 PENDING_BEHAVIOR_EVIDENCE：\n  ${empty.join("\n  ")}`,
  );
});

test("每条行为证据指针都指向仓内真实存在的文件", () => {
  const dangling: string[] = [];
  for (const capability of WORKFLOW_CAPABILITY_DEFINITION.capabilities) {
    for (const evidence of evidenceOf(capability)) {
      if (!existsSync(join(ROOT, evidence))) {
        dangling.push(`${capability.id} -> ${evidence}`);
      }
    }
  }

  assert.deepEqual(
    dangling,
    [],
    // fork 裁剪删掉了 tests/ 下 10 个被引用的文件却没人发现，正是因为这个断言
    // 当时不存在。指针悬空时给出可 grep 的清单，而不是一句「证据不足」。
    `这些行为证据指针指向不存在的文件（共 ${dangling.length} 条）：\n  ${dangling.join("\n  ")}`,
  );
});

test("行为证据只引用 tests/ 下的测试文件，不引用源码或文档", () => {
  const wrongKind: string[] = [];
  for (const capability of WORKFLOW_CAPABILITY_DEFINITION.capabilities) {
    for (const evidence of evidenceOf(capability)) {
      // 证据必须是可执行的测试；指向 src/ 或 docs/ 会让「有证据」变成空话。
      if (!evidence.startsWith("tests/") || !evidence.endsWith(".test.ts")) {
        wrongKind.push(`${capability.id} -> ${evidence}`);
      }
    }
  }

  assert.deepEqual(wrongKind, [], `证据必须形如 tests/<name>.test.ts：\n  ${wrongKind.join("\n  ")}`);
});

test("无覆盖的能力必须显式豁免，且豁免表里不留已失效的条目", () => {
  const capabilityIds = new Set<string>(WORKFLOW_CAPABILITY_DEFINITION.capabilities.map((capability) => capability.id));
  const stale = Object.keys(PENDING_BEHAVIOR_EVIDENCE).filter((id) => !capabilityIds.has(id));
  assert.deepEqual(stale, [], `PENDING_BEHAVIOR_EVIDENCE 里这些 id 已不在契约中，应删掉：\n  ${stale.join("\n  ")}`);

  // 反方向：被豁免的能力不得同时又拥有可用证据——那说明豁免该撤了。
  const coveredButExcused: string[] = [];
  for (const [id, reason] of Object.entries(PENDING_BEHAVIOR_EVIDENCE)) {
    if (!reason.trim()) coveredButExcused.push(`${id}: 豁免原因为空`);
    const capability = WORKFLOW_CAPABILITY_DEFINITION.capabilities.find((candidate) => candidate.id === id);
    if (capability && evidenceOf(capability).some((evidence) => existsSync(join(ROOT, evidence)))) {
      coveredButExcused.push(`${id}: 已有点得通的证据，去掉豁免`);
    }
  }
  assert.deepEqual(coveredButExcused, [], `豁免表状态不一致：\n  ${coveredButExcused.join("\n  ")}`);
});

test("契约里声明的证据文件本身不是空壳（至少含一个 test 声明）", () => {
  // 只断言「文件存在」会被一个 0 字节文件满足；这里要求文件里真的有测试。
  const hollow: string[] = [];
  const referenced = new Set<string>();
  for (const capability of WORKFLOW_CAPABILITY_DEFINITION.capabilities) {
    for (const evidence of evidenceOf(capability)) referenced.add(evidence);
  }

  for (const evidence of [...referenced].sort()) {
    const absolute = join(ROOT, evidence);
    if (!existsSync(absolute)) continue; // 悬空指针由上面的用例负责报
    const source = readFileSync(absolute, "utf-8");
    if (!/\btest\s*\(|\bdescribe\s*\(|\bit\s*\(/.test(source)) {
      hollow.push(`${evidence}: 没有任何 test/describe/it 声明`);
    }
  }

  assert.deepEqual(hollow, [], `这些被引为证据的文件里没有测试：\n  ${hollow.join("\n  ")}`);
});
