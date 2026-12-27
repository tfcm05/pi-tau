/**
 * 磁盘保留上限（默认 300 条终态运行）。
 *
 * 这是唯一阻止运行目录无限增长的地方，此前零覆盖：`maxTerminalRunsOnDisk` 在
 * tests/ 里一次都没出现过，`WorkflowManager` 也不暴露它（`createRunPersistence(cwd)`
 * 用默认值构造），所以只能直接对持久化层测。
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

function state(runId: string, updatedAt: string, extra: Partial<PersistedRunState> = {}): PersistedRunState {
  return {
    runId,
    workflowName: "retention-test",
    script: "export const meta = { name: 'retention-test', description: 'test' }",
    args: {},
    status: "completed",
    phases: [],
    agents: [],
    logs: [],
    startedAt: "2026-09-20T00:00:00.000Z",
    updatedAt,
    ...extra,
  };
}

test(
  "超过上限时删掉最旧的终态运行，并把侧文件一起清干净",
  withIsolatedHome(async (cwd) => {
    const runsDir = workflowProjectPaths(cwd).runsDir;
    const persistence = createRunPersistence(cwd, undefined, { maxTerminalRunsOnDisk: 2 });

    for (let i = 0; i < 5; i += 1) {
      // updatedAt 递增：保留策略按 updatedAt 从旧到新驱逐。
      persistence.save(state(`r${i}`, `2026-09-20T00:00:0${i}.000Z`));
    }

    assert.deepEqual(
      persistence.list().map((r) => r.runId).sort(),
      ["r3", "r4"],
      "只应留下最新的两条",
    );
    for (const gone of ["r0", "r1", "r2"]) {
      for (const suffix of [".json", ".json.bak", ".json.events.jsonl", ".log", ".journal.jsonl"]) {
        assert.equal(existsSync(join(runsDir, `${gone}${suffix}`)), false, `${gone}${suffix} 应被删掉`);
      }
    }
  }),
);

test(
  "非终态与待投递的运行永远不是驱逐候选",
  withIsolatedHome(async (cwd) => {
    const persistence = createRunPersistence(cwd, undefined, { maxTerminalRunsOnDisk: 1 });

    persistence.save(state("old-ok", "2026-09-20T00:00:01.000Z"));
    persistence.save(state("old-detached", "2026-09-20T00:00:02.000Z", { status: "detached" }));
    persistence.save(
      state("old-pending", "2026-09-20T00:00:03.000Z", { pendingDelivery: { kind: "text", text: "done" } }),
    );
    persistence.save(state("new-ok", "2026-09-20T00:00:04.000Z"));

    // save() 自己盖 updatedAt，同一毫秒内两笔就并列；因此这里只钉不变量：
    // 非终态与待投递永不驱逐，终态保留上限仍是 1（哪一条终态存活由并列顺序决定，不断言）。
    const ids = persistence.list().map((r) => r.runId).sort();
    assert.ok(ids.includes("old-detached"), "detached 永不驱逐");
    assert.ok(ids.includes("old-pending"), "待投递永不驱逐");
    assert.equal(ids.length, 3, "上限 1 条终态 + 2 条不可驱逐");
  }),
);
