/**
 * 测试脚手架的误用守卫。
 *
 * `withTempCwd` / `withIsolatedHome` 返回的是 **test 包装**（`() => Promise<void>`），
 * 不是 Promise。写成 `await withTempCwd(async (cwd) => {...})` 时 `await` 拿到的是那个
 * 函数本身，函数体一次都不会执行 —— 用例静默空过，`duration_ms` 接近 0。
 *
 * 这类假绿靠人眼看不出来（测试是绿的），所以用一条静态检查钉住。
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const REPO = process.cwd();
const THUNK_WRAPPERS = ["withTempCwd", "withIsolatedHome"];

/** 从 `(` 起找到配对的 `)`，返回它之后第一个非空白字符（用于判断有没有再调用一次）。 */
function charAfterCall(source: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        const rest = source.slice(i + 1).trimStart();
        return rest[0] ?? "";
      }
    }
  }
  return "";
}

/** 匹配点是否落在一段注释里（行注释或块注释）——注释里写反例不该算违规。 */
function inComment(source: string, index: number): boolean {
  const lineStart = source.lastIndexOf("\n", index) + 1;
  if (source.slice(lineStart, index).includes("//")) return true;
  const lastOpen = source.lastIndexOf("/*", index);
  const lastClose = source.lastIndexOf("*/", index);
  return lastOpen > lastClose;
}

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...testFiles(path));
    else if (entry.name.endsWith(".test.ts")) out.push(path);
  }
  return out;
}

test("没有把 test 包装当 Promise await 的用例", () => {
  const offenders: string[] = [];
  for (const path of testFiles(join(REPO, "tests"))) {
    const source = readFileSync(path, "utf8");
    for (const wrapper of THUNK_WRAPPERS) {
      // 该文件若自带同名定义（返回 Promise 的立即执行版），`await` 是正确的。
      if (new RegExp(`(?:async )?function ${wrapper}|const ${wrapper} =`).test(source)) continue;
      for (const match of source.matchAll(new RegExp(`await\\s+${wrapper}\\s*\\(`, "g"))) {
        if (inComment(source, match.index ?? 0)) continue;
        const openParen = source.indexOf("(", (match.index ?? 0) + match[0].length - 1);
        // `await withTempCwd(fn)()` 是正确的：await 作用在 thunk 的调用结果上。
        if (charAfterCall(source, openParen) === "(") continue;
        const line = source.slice(0, match.index).split("\n").length;
        offenders.push(`${relative(REPO, path)}:${line}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `这些用例会空过（包装未被调用）：${offenders.join(", ")}`);
});
