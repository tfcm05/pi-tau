/**
 * 仓库根定位（`resolveRepoRootFromModule`）：容器编排沙箱要把仓库根只读挂进容器，
 * 这个根必须与源码层数无关——文件搬进子目录或被打进 `dist/` 都得指向同一个根。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { resolveRepoRootFromModule } from "../../../src/workflow/script/process-sandbox.js";

test("向上找到最近的 package.json：源码层数与打包后的 dist/ 都指回同一个根", () => {
  const root = mkdtempSync(join(tmpdir(), "dw-root-"));
  try {
    writeFileSync(join(root, "package.json"), "{}\n");
    // 嵌套的 package.json 更近，先被找到（子包不算仓库根）。
    const nested = join(root, "vendor");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "package.json"), "{}\n");
    const deep = join(root, "src", "workflow", "script", "x");
    mkdirSync(deep, { recursive: true });
    assert.equal(resolveRepoRootFromModule(pathToFileURL(join(deep, "process-sandbox.ts")).href), root);
    assert.equal(resolveRepoRootFromModule(pathToFileURL(join(nested, "y.ts")).href), nested);
    // 打包形态：dist/ 下没有 package.json，仍然回到包根。
    const dist = join(root, "dist");
    mkdirSync(dist, { recursive: true });
    assert.equal(resolveRepoRootFromModule(pathToFileURL(join(dist, "index.js")).href), root);
    // 包根本身同样成立。
    assert.equal(resolveRepoRootFromModule(pathToFileURL(join(root, "process-sandbox.js")).href), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("找不到 package.json 时明确报错，不猜路径", () => {
  // 宿主环境偶然在 /tmp 或 / 有 package.json 时这条前提不成立，跳过而不是误报。
  if (existsSync(join(tmpdir(), "package.json")) || existsSync("/package.json")) return;
  const lonely = join(mkdtempSync(join(tmpdir(), "dw-noroot-")), "a", "b");
  mkdirSync(lonely, { recursive: true });
  try {
    assert.throws(
      () => resolveRepoRootFromModule(pathToFileURL(join(lonely, "process-sandbox.ts")).href),
      /provable dispatch: cannot locate repository root above .* \(no package\.json\)/,
    );
  } finally {
    rmSync(join(lonely, "..", ".."), { recursive: true, force: true });
  }
});
