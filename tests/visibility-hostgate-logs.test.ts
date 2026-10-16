/**
 * P2 可见性：hostGate/maxCost 标注 + 只读 filePager（设计 v1.1.1 §6 T1–T10）。
 * 运行：node --experimental-transform-types --import ./tests/harness/ts-js-resolve.mjs --test tests/visibility-hostgate-logs.test.ts
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keyToAction } from "../src/ui/navigator/keys.js";
import { NavigatorState } from "../src/ui/navigator/state.js";
import {
  FILE_PAGER_TAIL_BYTES,
  openRunSidecarFile,
} from "../src/ui/navigator/file-pager.js";
import {
  formatGateCostDetailLines,
  formatGateCostSuffix,
} from "../src/ui/navigator/visibility-annotate.js";
import { hostGateSummaryForUi } from "../src/workflow/host-gate.js";
import { workflowProjectPaths } from "../src/infra/persistence/paths.js";

function tempProject(): { cwd: string; runsDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), "pi-vis-"));
  const runsDir = workflowProjectPaths(cwd).runsDir;
  mkdirSync(runsDir, { recursive: true });
  return { cwd, runsDir };
}

function cleanupProject(cwd: string, runsDir: string): void {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
}

test("T1：hostGateSummary 截断；空命令不作为有门展示", () => {
  assert.equal(hostGateSummaryForUi("npm test"), "npm test");
  const long = "x".repeat(80);
  const s = hostGateSummaryForUi(long, 60);
  assert.ok(s.endsWith("…"));
  assert.ok([...s].length <= 60);
  assert.equal(formatGateCostSuffix({}), "");
  assert.deepEqual(formatGateCostDetailLines({}), []);
});

test("T2：maxCost 与 hostGate 后缀格式；旧记录无字段不标", () => {
  assert.equal(
    formatGateCostSuffix({ hostGateSummary: "npm test", maxCost: 1.5 }),
    " · hostGate:npm test · maxCost:1.5",
  );
  assert.equal(formatGateCostSuffix({ maxCost: 2 }), " · maxCost:2");
  assert.equal(formatGateCostSuffix({ hostGateSummary: undefined, maxCost: undefined }), "");
  assert.deepEqual(formatGateCostDetailLines({ hostGateSummary: "npm test", maxCost: 1.5 }), [
    "宿主门：npm test",
    "单步上限：1.5",
  ]);
});

test("T3：l/o 映射；savedDetail 不响应；与 R 并存", () => {
  assert.equal(keyToAction("l", "runs", "run").type, "openLog");
  assert.equal(keyToAction("o", "timeline", "run").type, "openPolicy");
  assert.equal(keyToAction("l", "savedDetail").type, "none");
  assert.equal(keyToAction("o", "savedDetail", "saved").type, "none");
  assert.equal(keyToAction("R", "runs", "run").type, "rerunFromFailed");
});

test("T4/T5：打开存在的 .log；缺文件 → ok:false", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const runId = "run-vis-1";
    writeFileSync(join(runsDir, `${runId}.log`), "hello-log-line\nsecond\n", "utf8");
    const ok = await openRunSidecarFile({ cwd, runId, kind: "log" });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.lines.some((l) => l.includes("hello-log-line")));
      assert.equal(ok.tailed, false);
    }
    const missing = await openRunSidecarFile({ cwd, runId: "no-such-run", kind: "log" });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.reason, /不存在|非法/);
  } finally {
    cleanupProject(cwd, runsDir);
  }
});

test("T6：非法 runId / symlink 文件 → 不打开", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    assert.equal((await openRunSidecarFile({ cwd, runId: "../etc", kind: "log" })).ok, false);
    assert.equal((await openRunSidecarFile({ cwd, runId: "bad/id", kind: "log" })).ok, false);

    const runId = "run-sym";
    const target = join(runsDir, `${runId}.log`);
    writeFileSync(target, "real\n", "utf8");
    const outside = join(cwd, "outside-secret.txt");
    writeFileSync(outside, "SECRET\n", "utf8");
    rmSync(target);
    symlinkSync(outside, target);
    const sym = await openRunSidecarFile({ cwd, runId, kind: "log" });
    assert.equal(sym.ok, false);
    if (!sym.ok) assert.match(sym.reason, /symlink|常规|拒绝/);
  } finally {
    cleanupProject(cwd, runsDir);
  }
});

test("T7：超大文件只读尾部；半行处理", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const runId = "run-big";
    const path = join(runsDir, `${runId}.log`);
    // 前缀超长无换行 + 完整尾行，确保切尾后丢半行仍能看到 TAIL_MARK
    writeFileSync(
      path,
      `${"y".repeat(FILE_PAGER_TAIL_BYTES + 64)}\nKEEP_LINE\nTAIL_MARK\n`,
      "utf8",
    );
    const ok = await openRunSidecarFile({ cwd, runId, kind: "log" });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.tailed, true);
      assert.ok(ok.lines[0]?.includes("仅显示尾部"));
      assert.ok(ok.lines.some((l) => l.includes("TAIL_MARK")));
      assert.ok(ok.lines.some((l) => l.includes("KEEP_LINE")));
    }
  } finally {
    cleanupProject(cwd, runsDir);
  }
});

test("T8：filePager 状态机；副作用键在 browse 有映射（open 早退忽略）", () => {
  const state = new NavigatorState();
  state.beginFilePager({
    runId: "run-a",
    kind: "log",
    title: "run-a.log",
    lines: ["a", "b", "c", "d", "e"],
  });
  assert.equal(state.mode, "filePager");
  state.scrollFilePager(1, 2);
  assert.equal(state.filePager?.scroll, 1);
  for (const k of ["d", "r", "R", "f", "w", "x", "p", "s", "T", "shift+r", "shift+t"]) {
    const a = keyToAction(k, "runs", "run");
    assert.notEqual(a.type, "none", `browse maps ${k}`);
  }
  assert.equal(state.mode, "filePager");
  state.exitFilePager();
  assert.equal(state.mode, "browse");
  assert.equal(state.filePager, undefined);
});

test("T10：open policy 只读；file-pager 不 import HMAC verify", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const runId = "run-pol";
    writeFileSync(join(runsDir, `${runId}.policy.jsonl`), '{"cardId":"c1"}\n', "utf8");
    const ok = await openRunSidecarFile({ cwd, runId, kind: "policy" });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.lines.some((l) => l.includes("cardId")));
      assert.equal(ok.title, `${runId}.policy.jsonl`);
    }
    const src = readFileSync(new URL("../src/ui/navigator/file-pager.ts", import.meta.url), "utf8");
    // 注释可提 HMAC；不得 import 校验 API（允许 seal.js 的 safePolicyFileStem）
    assert.ok(!/verifyPolicyDenied|createHmac/.test(src));
    assert.ok(!/from ["'].*policy\/(?!seal)/.test(src));
  } finally {
    cleanupProject(cwd, runsDir);
  }
});

test("N1：runsDir 为 symlink 时仍可打开", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-vis-"));
  const realRuns = mkdtempSync(join(tmpdir(), "pi-vis-runs-"));
  const paths = workflowProjectPaths(cwd);
  try {
    mkdirSync(paths.rootDir, { recursive: true });
    // 用 symlink 替换 runsDir
    symlinkSync(realRuns, paths.runsDir);
    const runId = "run-linkdir";
    writeFileSync(join(realRuns, `${runId}.log`), "via-symlink-dir\n", "utf8");
    const ok = await openRunSidecarFile({ cwd, runId, kind: "log" });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.ok(ok.lines.some((l) => l.includes("via-symlink-dir")));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(paths.rootDir, { recursive: true, force: true });
    rmSync(realRuns, { recursive: true, force: true });
  }
});
