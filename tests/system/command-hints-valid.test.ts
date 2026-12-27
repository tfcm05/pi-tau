/** 用法提示按真实的命令目录核对，不得引用不存在的子命令。 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { WORKFLOWS_SUBCOMMANDS } from "../../src/workflow/commands/slash/workflows-catalog.js";

/** `src/` 下所有 .ts 文件（递归）。测试不读 node_modules，也不读测试自身。 */
function sourceFiles(dir = join(process.cwd(), "src")): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

const known = new Set<string>(WORKFLOWS_SUBCOMMANDS.map((spec) => spec.name));

test("用法提示只引用当前公开的 Workflow 命令，不再引导用户进入 /plan", () => {
  const offenders: string[] = [];
  for (const file of sourceFiles()) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/用法[：:]\s*\/(plan|workflows)\b(?:[ \t]+([a-z-]+))?/gu)) {
      if (match[1] === "plan" || (match[2] && !known.has(match[2]))) offenders.push(`${file}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});
