/**
 * 只读打开密封 policies/<taskKey>.json（filePager；O_NOFOLLOW）。
 * 运行：npm run test:unit -- tests/navigator-sealed-policy-pager.test.ts
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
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
  openSealedPolicyFile,
  resolveSealedPolicyTaskKey,
} from "../src/ui/navigator/file-pager.js";
import { safePolicyFileStem, sealedPolicyPath } from "../src/sealed-tool-policy/seal.js";
import { workflowProjectPaths } from "../src/infra/persistence/paths.js";

function tempProject(): { cwd: string; runsDir: string } {
  const cwd = mkdtempSync(join(tmpdir(), "pi-sealed-policy-"));
  const runsDir = workflowProjectPaths(cwd).runsDir;
  mkdirSync(runsDir, { recursive: true });
  return { cwd, runsDir };
}

function cleanup(cwd: string, runsDir: string): void {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
}

test("y 映射 openSealedPolicy；不占 l/o", () => {
  assert.equal(keyToAction("y", "timeline", "run").type, "openSealedPolicy");
  assert.equal(keyToAction("y", "runs", "run").type, "openSealedPolicy");
  assert.equal(keyToAction("y", "savedDetail").type, "none");
  assert.equal(keyToAction("l", "runs", "run").type, "openLog");
  assert.equal(keyToAction("o", "runs", "run").type, "openPolicy");
});

test("真文件打开；标题区分密封 TaskPolicy", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const runId = "run-sealed-1";
    const taskKey = "implement-step";
    const path = sealedPolicyPath(runsDir, runId, taskKey);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        {
          v: 1,
          capsuleId: "cap",
          taskKey,
          cardId: "c1",
          policySha256: "abc",
          policy: { taskKey, cardId: "c1", tools: [] },
          sealedAt: "2026-01-01T00:00:00Z",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    const ok = await openSealedPolicyFile({ cwd, runId, taskKey });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.kind, "sealedPolicy");
      assert.equal(ok.title, `policies/${safePolicyFileStem(taskKey)}.json`);
      assert.ok(ok.lines[0]?.includes("密封 TaskPolicy"));
      assert.ok(ok.lines.some((l) => l.includes("implement-step")));
    }
  } finally {
    cleanup(cwd, runsDir);
  }
});

test("缺文件 / 非法 taskKey / 非法 runId", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const miss = await openSealedPolicyFile({
      cwd,
      runId: "run-sealed-miss",
      taskKey: "nope",
    });
    assert.equal(miss.ok, false);
    assert.equal((await openSealedPolicyFile({ cwd, runId: "../x", taskKey: "a" })).ok, false);
    assert.equal((await openSealedPolicyFile({ cwd, runId: "run-ok", taskKey: ".." })).ok, false);
    assert.equal((await openSealedPolicyFile({ cwd, runId: "run-ok", taskKey: "" })).ok, false);
    // X1：含 / 的 taskKey 不再预拒；无文件时仍 ok:false（文件不存在）
    const slash = await openSealedPolicyFile({ cwd, runId: "run-ok", taskKey: "a/b" });
    assert.equal(slash.ok, false);
    if (!slash.ok) assert.match(slash.reason, /不存在|越界/);
  } finally {
    cleanup(cwd, runsDir);
  }
});

test("symlink 文件拒绝", async () => {
  const { cwd, runsDir } = tempProject();
  try {
    const runId = "run-sealed-sym";
    const taskKey = "step";
    const path = sealedPolicyPath(runsDir, runId, taskKey);
    mkdirSync(join(path, ".."), { recursive: true });
    const outside = join(cwd, "secret.json");
    writeFileSync(outside, '{"secret":true}\n', "utf8");
    symlinkSync(outside, path);
    const sym = await openSealedPolicyFile({ cwd, runId, taskKey });
    assert.equal(sym.ok, false);
    if (!sym.ok) assert.match(sym.reason, /symlink|常规|拒绝/);
  } finally {
    cleanup(cwd, runsDir);
  }
});

test("resolveSealedPolicyTaskKey 优先时间轴 DENIED", () => {
  assert.equal(
    resolveSealedPolicyTaskKey({
      timelineCursor: 1,
      timeline: [
        { kind: "log", label: "x" },
        { kind: "policy.denied", taskKey: "from-denied", label: "DENIED" },
      ],
      denied: [{ taskKey: "older" }],
    }),
    "from-denied",
  );
  assert.equal(
    resolveSealedPolicyTaskKey({
      denied: [{ taskKey: "a" }, { taskKey: "b" }],
    }),
    "b",
  );
  assert.equal(resolveSealedPolicyTaskKey({}), undefined);
});

test("filePager 可承载 sealedPolicy kind", () => {
  const state = new NavigatorState();
  state.beginFilePager({
    runId: "run-a",
    kind: "sealedPolicy",
    title: "policies/x.json",
    lines: ["a", "b"],
  });
  assert.equal(state.mode, "filePager");
  assert.equal(state.filePager?.kind, "sealedPolicy");
  state.exitFilePager();
  assert.equal(state.mode, "browse");
});
