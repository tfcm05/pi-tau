/** 计划钉扎单点核对；todos 同 turn 无双读。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyPlanPin, verifyPlanPinHashes } from "../src/sealed-tool-policy/verify-plan-pin.js";
import { sha256Text } from "../src/sealed-tool-policy/hash.js";
import {
  __todosDiskReadCount,
  beginTodosTurnCache,
  endTodosTurnCache,
  loadTodos,
  loadTodosWithMeta,
  setGates,
} from "../src/plan/todos/store.js";
import { syncArtefactFromDispatchPlan } from "../src/plan/artefact/store.js";

test("verifyPlanPin：内容/脚本漂移与匹配", () => {
  const plan = "# hello\n";
  const script = "export default async () => {};\n";
  const contentSha = sha256Text(plan);
  const scriptSha = sha256Text(script);
  assert.equal(verifyPlanPin({ expectedContentSha256: contentSha, planBytes: plan }).ok, true);
  assert.equal(
    verifyPlanPin({ expectedContentSha256: contentSha, planBytes: plan + "x" }).ok,
    false,
  );
  assert.equal(
    verifyPlanPin({ expectedScriptSha256: scriptSha, scriptBytes: script }).ok,
    true,
  );
  assert.equal(
    verifyPlanPinHashes(
      { contentSha256: contentSha, scriptSha256: scriptSha },
      { contentSha256: contentSha, scriptSha256: scriptSha },
    ).ok,
    true,
  );
  assert.equal(
    verifyPlanPinHashes(
      { contentSha256: contentSha, scriptSha256: "0".repeat(64) },
      { contentSha256: contentSha, scriptSha256: scriptSha },
    ).ok,
    false,
  );
});

test("todos：同 turn cache 下同一路径只读盘一次", () => {
  const cwd = mkdtempSync(join(tmpdir(), "todos-cache-"));
  try {
    const plan = {
      task: "t",
      tasks: [{ description: "a", label: "T1" }],
      script: "plan" as const,
      agentsNote: "",
      design: "d",
    };
    const a = syncArtefactFromDispatchPlan(cwd, "t", plan, null);
    setGates(cwd, a.planId, { cascade: true, dispatchPerm: false });

    const before = __todosDiskReadCount;
    beginTodosTurnCache();
    loadTodosWithMeta(cwd, a.planId);
    loadTodos(cwd, a.planId);
    loadTodosWithMeta(cwd, a.planId);
    endTodosTurnCache();
    assert.equal(__todosDiskReadCount - before, 1, "one disk read for three loads in turn");

    const mid = __todosDiskReadCount;
    loadTodos(cwd, a.planId);
    loadTodos(cwd, a.planId);
    assert.equal(__todosDiskReadCount - mid, 2);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
