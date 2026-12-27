/**
 * 设置加载的边缘输入：坏类型、越界值、非对象根、以及「高层级给了坏值」时下层是否还活着。
 *
 * 正常路径由 `tests/unit/workflow/infra-settings.test.ts` 覆盖。这里只钉「用户手改坏了会怎样」：
 * 唯一正确的结果是**丢弃该项、其余照常**，而不是抛错或把字符串当数字用下去。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadWorkflowSettings } from "../../../src/workflow/infra/persistence/settings.js";
import { MAX_AGENT_RETRIES, MAX_CONCURRENCY } from "../../../src/workflow/infra/runtime/config.js";

/** 把 JSON 文本写进独立的设置文件，返回其路径。 */
function settingsFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "settings-edge-"));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "settings.json");
  writeFileSync(path, body, "utf8");
  return path;
}

test("坏类型一律丢弃，不抛错也不做隐式转换", () => {
  const settings = loadWorkflowSettings(
    settingsFile(
      JSON.stringify({
        defaultConcurrency: "5",
        defaultAgentRetries: true,
        defaultTokenBudget: "1e5",
        defaultAgentTimeoutMs: "30000",
        progressPanelMode: "verbose",
        inheritMainModel: "yes",
        persistAgentSessions: 1,
        excludeSubagentTools: "workflow",
      }),
    ),
  );
  assert.deepEqual(settings, {});
});

test("越界数值：并发夹到上限，其余越界丢弃", () => {
  const settings = loadWorkflowSettings(
    settingsFile(
      JSON.stringify({
        defaultConcurrency: 999,
        defaultAgentRetries: -1,
        defaultTokenBudget: 0,
        defaultAgentTimeoutMs: 0,
      }),
    ),
  );
  assert.equal(settings.defaultConcurrency, MAX_CONCURRENCY);
  // 0 在语义上不是「不设」而是非法（不设用 null），越界项整条丢弃。
  assert.equal(settings.defaultAgentRetries, undefined);
  assert.equal(settings.defaultTokenBudget, undefined);
  assert.equal(settings.defaultAgentTimeoutMs, undefined);
});

test("上界内的值原样保留，小数被取整", () => {
  const settings = loadWorkflowSettings(
    settingsFile(
      JSON.stringify({
        defaultAgentRetries: MAX_AGENT_RETRIES,
        defaultConcurrency: 3,
        defaultTokenBudget: 12.9,
        progressPanelMaxAgents: 4.7,
      }),
    ),
  );
  assert.equal(settings.defaultAgentRetries, MAX_AGENT_RETRIES);
  assert.equal(settings.defaultConcurrency, 3);
  assert.equal(settings.defaultTokenBudget, 12);
  assert.equal(settings.progressPanelMaxAgents, 4);
});

test("根不是对象时视为空设置", () => {
  for (const body of ["[]", '"text"', "null", "42", "true"]) {
    assert.deepEqual(loadWorkflowSettings(settingsFile(body)), {}, `body=${body}`);
  }
});

test("数组项里的非字符串被过滤，不留空洞", () => {
  const settings = loadWorkflowSettings(
    settingsFile(JSON.stringify({ excludeSubagentTools: ["a", 1, null, "  ", "b"] })),
  );
  assert.deepEqual(settings.excludeSubagentTools, ["a", "b"]);
});

test("高层级给了坏值时，下层的有效值仍然生效", () => {
  const global = settingsFile(JSON.stringify({ defaultConcurrency: 4 }));
  const localDir = mkdtempSync(join(tmpdir(), "settings-local-"));
  mkdirSync(localDir, { recursive: true });
  const local = join(localDir, "settings.local.json");
  // 坏值：既不是数字也不合法 → 该层应当没有设置 defaultConcurrency
  writeFileSync(local, JSON.stringify({ defaultConcurrency: "many", progressPanelMode: "compact" }), "utf8");

  const settings = loadWorkflowSettings({ settingsPath: global, projectLocalSettingsPath: local });
  assert.equal(settings.defaultConcurrency, 4, "坏值不该抹掉下层的有效值");
  assert.equal(settings.progressPanelMode, "compact", "同一层的其它键不受牵连");
});
