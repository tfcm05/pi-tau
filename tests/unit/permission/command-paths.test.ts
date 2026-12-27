/**
 * 命令行作用对象（match.commandPaths）的目标提取与规则判定。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractCommandTargets } from "../../../src/permission/command-targets.js";
import { DANGEROUS_COMMAND_OPTIONS } from "../../../src/permission/dangerous-command.js";
import { withDefaultRules } from "../../../src/permission/default-rules.js";
import { ruleTargetFor } from "../../../src/permission/rule-gate.js";
import { evaluateRules, projectRootForMatch, validateRule } from "../../../src/permission/index.js";
import type { PermissionRule } from "../../../src/permission/rules/types.js";

function withTmp(fn: (root: string) => Promise<void> | void) {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "ptau-command-paths-"));
    try {
      await fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function allowRule(overrides: Partial<PermissionRule["match"]> = {}): PermissionRule {
  return {
    id: "allow-custom-rm",
    action: "allow",
    match: {
      name: "bash",
      commandPattern: "\\brm\\b",
      commandOptions: DANGEROUS_COMMAND_OPTIONS,
      commandPaths: ["{project}/**"],
      ...overrides,
    },
  };
}

function evaluate(root: string, command: string, rules: readonly PermissionRule[] = withDefaultRules([allowRule()])) {
  return evaluateRules(rules, ruleTargetFor("bash", { command }, root));
}

test("提取 rm 等文件操作命令的目标路径，并识别无法解析的命令", withTmp((root) => {
  mkdirSync(join(root, "sub"));
  const inside = extractCommandTargets("rm -rf build a.txt", root, DANGEROUS_COMMAND_OPTIONS);
  assert.equal(inside.supported, true);
  assert.equal(inside.unresolved, false);
  assert.deepEqual(inside.paths, [join(projectRootForMatch(root), "build"), join(projectRootForMatch(root), "a.txt")]);

  for (const command of ["rtk rm a.txt", "command rm a.txt", "FOO=1 rm a.txt", "env rm a.txt", "rm a.txt 2>/dev/null"]) {
    const got = extractCommandTargets(command, root, DANGEROUS_COMMAND_OPTIONS);
    assert.equal(got.supported, true, `${command} 应可解析`);
    assert.equal(got.unresolved, false, `${command} 不应 unresolved`);
    assert.deepEqual(got.paths, [join(projectRootForMatch(root), "a.txt")], command);
  }

  // 多段命令全部是已支持的 rm 时目标可合计
  const multi = extractCommandTargets("rm a.txt && rm -f b.txt", root, DANGEROUS_COMMAND_OPTIONS);
  assert.equal(multi.supported, true);
  assert.equal(multi.unresolved, false);
  assert.deepEqual(multi.paths, [join(projectRootForMatch(root), "a.txt"), join(projectRootForMatch(root), "b.txt")]);

  for (const command of ["chmod 755 run.sh", "chmod -R 755 dir", "chmod -x run.sh", "chown root app", "shred -u a.txt", "truncate -s 0 a.txt"]) {
    const got = extractCommandTargets(command, root, DANGEROUS_COMMAND_OPTIONS);
    assert.equal(got.supported, true, `${command} 应可解析`);
    assert.equal(got.unresolved, false, `${command} 不应 unresolved`);
    assert.ok(got.paths.every((p) => p.startsWith(`${projectRootForMatch(root)}/`)), command);
  }

  for (const command of [
    "echo rm a.txt",
    "sudo rm a.txt",
    "rm $FILE",
    "rm a.txt > out.log",
    "rm ~/a.txt",
    "/bin/rm a.txt",
    "rm a.txt && curl https://example.com",
    "rm a.txt | sh",
  ]) {
    const got = extractCommandTargets(command, root, DANGEROUS_COMMAND_OPTIONS);
    assert.equal(got.unresolved, true, `${command} 应 unresolved`);
    assert.equal(got.supported, false, `${command} 不应 supported`);
  }
}));

test("symlink 逃出项目的目标不会被当作项目内路径", withTmp((root) => {
  const outside = mkdtempSync(join(tmpdir(), "ptau-outside-"));
  try {
    mkdirSync(join(root, "sub"));
    symlinkSync(outside, join(root, "sub", "link"));
    const got = extractCommandTargets("rm sub/link/file", root, DANGEROUS_COMMAND_OPTIONS);
    assert.equal(got.supported, true);
    assert.equal(got.unresolved, false);
    assert.equal(got.paths.length, 1);
    assert.ok(!got.paths[0]!.startsWith(`${projectRootForMatch(root)}/`), `应解析到项目外：${got.paths[0]}`);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));

test("match.commandPaths：项目内简单 rm 命中 allow，项目外/不可解析仍 ask", withTmp((root) => {
  const insideCommands = ["rm a.txt", "rm -rf build", "rm -f a.txt b.txt", "rtk rm a.txt", "FOO=1 rm a.txt", "rm a.txt && rm b.txt"];
  for (const command of insideCommands) {
    const decision = evaluate(root, command);
    assert.equal(decision.action, "allow", `${command} 应命中项目级允许`);
    assert.equal(decision.ruleId, "allow-custom-rm", command);
  }

  const outsideCommands = [
    "rm /etc/passwd",
    "rm ../outside.txt",
    "rm a.txt && rm /etc/passwd",
    "rm $FILE",
    "sudo rm a.txt",
    "rm -rf .",
    "rm a.txt && curl https://example.com",
    "echo rm a.txt",
  ];
  for (const command of outsideCommands) {
    const decision = evaluate(root, command);
    assert.equal(decision.action, "ask", `${command} 不应命中项目级允许`);
    assert.notEqual(decision.ruleId, "allow-custom-rm", command);
  }
}));

test("commandPaths 规则校验与自定义 glob", () => {
  assert.equal(
    validateRule({ id: "x", action: "allow", match: { name: "bash", commandPattern: "rm", commandPaths: ["{project}/tmp/**"] } }, "x").match.commandPaths?.[0],
    "{project}/tmp/**",
  );
  assert.throws(
    () => validateRule({ id: "x", action: "allow", match: { name: "bash", commandPaths: [] } }, "x"),
    /commandPaths/,
  );
  assert.throws(
    () => validateRule({ id: "x", action: "allow", match: { name: "bash", commandPaths: ["/a", 1] } }, "x"),
    /commandPaths/,
  );
});
