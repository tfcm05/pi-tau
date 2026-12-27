/**
 * 持久化与生命周期可靠性：删除路径的租约门控 + 恢复候选清理 + logger 追加语义。
 *
 * 三组契约（都不触发 SDK 值导入，故可用零依赖测试网直读 src/）：
 *
 * 1. `deleteRunFiles`（src/workflow/infra/persistence/run.ts）必须在**释放锁之前**把每一个
 *    可读的恢复候选删掉——主记录、`.bak`、`.tmp`、journal 侧文件、`.log`。
 *    否则外来 resume 在这个窗口拿到锁后，仍能读到存活记录并把已删运行复活。
 * 2. `WorkflowManager.control("delete")`（src/workflow/manager/manager.ts 的 `tryAcquireDeleteLease`）
 *    对不归本实例所有的运行必须先取得租约；另一个活实例持锁时**拒绝**删除，
 *    且保持不抛异常契约。
 * 3. `logger.persist()`（src/workflow/infra/runtime/logger.ts）只追加尚未落盘的行，且
 *    一次恢复后的新 logger 不得截断上一次执行已写入的行。
 *
 * 运行：npm run test:unit
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { createWorkflowLogger } from "../../../src/workflow/infra/runtime/logger.js";
import { WorkflowManager } from "../../../src/workflow/manager/manager.js";
import { assertAccepted, assertRejected } from "../../helpers/manager-fixtures.js";
import { newTestManager } from "../../helpers/manager.js";

/** 每个用例一个临时 cwd：这些路径是真的文件，内存桩糊不过去。 */
function withTempCwd(run: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "pdw-del224-"));
  try {
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function stateFor(runId: string): PersistedRunState {
  const now = new Date().toISOString();
  return {
    runId,
    workflowName: "w",
    script: "export const meta = { name: 'w' }",
    status: "detached",
    phases: [],
    agents: [],
    logs: [],
    startedAt: now,
    updatedAt: now,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. 删除：恢复候选先于锁消失
// ═══════════════════════════════════════════════════════════════════════════

test("删除在释放锁之前清掉主记录、.bak 与 .tmp（恢复候选不为外来 resume 留门）", () => {
  withTempCwd((cwd) => {
    const runId = "delete-lock-last";
    let rp!: ReturnType<typeof createRunPersistence>;
    // 锁一被 unlink 就立刻问“此刻还能 load 到记录吗”。能，就说明删数据晚于放锁，
    // 那个窗口里任何外来进程都能把已删的运行复活。
    const recordVisibleWhenLockReleased: Array<{ path: string; record: PersistedRunState | null }> = [];
    rp = createRunPersistence(cwd, {
      unlinkSync(path) {
        const file = String(path);
        if (file.endsWith(`${runId}.lock`)) {
          recordVisibleWhenLockReleased.push({ path: file, record: rp.load(runId) });
        }
        unlinkSync(path);
      },
    });

    const state = stateFor(runId);
    rp.save(state);
    const { runsDir } = workflowProjectPaths(cwd);

    // save() 经 tmp+rename 落盘，主文件旁正常会留下恢复候选；显式补齐 .bak/.tmp，
    // 模拟崩溃后残留的最坏情况。
    for (const path of [join(runsDir, `${runId}.json.bak`), join(runsDir, `${runId}.json.tmp`)]) {
      writeFileSync(path, JSON.stringify(state));
    }
    const lease = rp.acquireRunLease(runId);
    assert.ok(lease, "删除前锁应存在");

    assert.equal(rp.delete(runId), false, "未出示凭据不能删除持有租约的记录");
    assert.equal(rp.delete(runId, lease), true);
    assert.equal(recordVisibleWhenLockReleased.length, 1, "锁恰好释放一次");
    assert.equal(
      recordVisibleWhenLockReleased[0].record,
      null,
      "锁释放时已无可读记录——否则外来 resume 能复活刚删掉的运行",
    );
    for (const suffix of [".json", ".json.bak", ".json.tmp", ".lock"]) {
      assert.equal(existsSync(join(runsDir, `${runId}${suffix}`)), false, `${runId}${suffix} 应已删除`);
    }
  });
});

test("删除同时清掉 .log 伴生文件", () => {
  withTempCwd((cwd) => {
    const runId = "delete-companions";
    const rp = createRunPersistence(cwd);
    rp.save(stateFor(runId));
    const { runsDir } = workflowProjectPaths(cwd);

    const logPath = join(runsDir, `${runId}.log`);
    writeFileSync(logPath, "hello\n");

    assert.equal(rp.delete(runId), true);
    assert.equal(existsSync(logPath), false, ".log 应随删");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. 删除：租约门控（manager 层）
// ═══════════════════════════════════════════════════════════════════════════

/** 只锁不跑脚本的实例：拿它自己的持久化对象占住租约，冒充“另一个活进程”。 */
function newManager(cwd: string, sessionId: string): WorkflowManager {
  return newTestManager({ cwd, sessionId }).manager;
}

test("另一活实例持锁时拒绝删除，且不抛异常", () => {
  withTempCwd((cwd) => {
    const runId = "lease-gate";
    const owner = newManager(cwd, "sess-owner");
    const other = newManager(cwd, "sess-other");

    owner.getPersistence().save(stateFor(runId));
    const lease = owner.getPersistence().acquireRunLease(runId);
    assert.ok(lease, "owner 应拿到租约");

    // other 的 registry 里没有这个运行 ⇒ 走跨进程删除分支 ⇒ 必须先拿到租约。
    assertRejected(other.control("delete", runId), "LEASE_BUSY");
    // 拒绝之后记录必须原样还在。
    assert.ok(other.getPersistence().load(runId), "拒绝之后记录必须原样还在");
  });
});

test("无人持锁时删除照常成功（门控不放走本该成功的删除）", () => {
  withTempCwd((cwd) => {
    const runId = "lease-free";
    const manager = newManager(cwd, "sess-free");
    manager.getPersistence().save(stateFor(runId));

    assertAccepted(manager.control("delete", runId), "没有竞争者时应删除成功",
      { action: "delete", runId, state: "deleted" });
    assert.equal(manager.getPersistence().load(runId), null, "记录应确实消失");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. logger：追加语义
// ═══════════════════════════════════════════════════════════════════════════

test("persist 只追加尚未落盘的行，不整文件重写", () => {
  withTempCwd((cwd) => {
    const logger = createWorkflowLogger({ cwd, runId: "run-x" });
    logger.log("line-1");
    const file = logger.persist();
    assert.ok(file, "persist 应返回日志路径");
    logger.log("line-2");
    logger.persist();

    const content = readFileSync(file, "utf8");
    assert.ok(content.includes("line-1"));
    assert.ok(content.includes("line-2"));
    assert.equal(content.match(/line-1/g)?.length, 1, "已落盘的行不得被重写一次");
  });
});

test("恢复产生的同 runId 新 logger 追加而非截断上一次执行的行", () => {
  withTempCwd((cwd) => {
    const first = createWorkflowLogger({ cwd, runId: "run-y" });
    first.log("before-pause");
    const file = first.persist();
    assert.ok(file);

    // 恢复拿到的是同一 runId 的**全新** logger，只持有本次执行的日志。
    const resumed = createWorkflowLogger({ cwd, runId: "run-y" });
    resumed.log("after-resume");
    resumed.persist();

    const content = readFileSync(file, "utf8");
    assert.ok(content.includes("before-pause"), "暂停前执行的行必须存活");
    assert.ok(content.includes("after-resume"));
  });
});

test("瞬时写失败不丢待写记录：恢复可写后把缺失的行按原顺序补齐、且不重复", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("以 root 运行时文件权限不起作用，无法制造写失败");
    return;
  }
  withTempCwd((cwd) => {
    const logger = createWorkflowLogger({ cwd, runId: "run-z" });
    const { runsDir } = workflowProjectPaths(cwd);
    const file = join(runsDir, "run-z.log");
    // 先把文件建出来（persist 的契约）；此时无行可写，内容是空的。
    assert.ok(logger.persist());

    // 只读文件让 appendFileSync 抛 EACCES —— 一次真实的瞬时写失败。
    chmodSync(file, 0o444);
    logger.log("alpha");
    logger.log("bravo");
    assert.equal(readFileSync(file, "utf8"), "", "写失败期间磁盘上不应出现任何行");

    chmodSync(file, 0o644);
    const persisted = logger.persist();
    assert.ok(persisted, "恢复可写后 persist 应成功");

    const content = readFileSync(file, "utf8");
    assert.equal(content.match(/alpha/g)?.length, 1, "失败期间的行必须补齐且恰好一次");
    assert.equal(content.match(/bravo/g)?.length, 1, "bravo 恰好落盘一次");
    assert.ok(content.indexOf("alpha") < content.indexOf("bravo"), "补齐必须保持原始顺序");
  });
});

test("persist 契约：即使一行未写也要把文件建出来", () => {
  withTempCwd((cwd) => {
    const logger = createWorkflowLogger({ cwd, runId: "run-empty" });
    const file = logger.persist();
    assert.ok(file, "persist 应返回路径");
    assert.equal(existsSync(file), true, "路径必须指向真实存在的文件");
  });
});

test("logger 实时追加，关闭持久化仍净化并通知，但不创建文件", () => {
  withTempCwd((cwd) => {
    const { runsDir } = workflowProjectPaths(cwd);
    const seen: string[] = [];
    for (const persist of [false, true]) {
      const runId = `logger-${persist}`;
      const file = join(runsDir, `${runId}.log`);
      const logger = createWorkflowLogger({ cwd, runId, persist, onLog: (line) => seen.push(line) });
      logger.warn("\x1b[31mwarning\x1b[0m");
      if (persist) assert.match(readFileSync(file, "utf8"), /\[WARN\] warning\n$/);
      logger.error("error");
      assert.equal(logger.persist(), persist ? file : null);
      assert.equal(existsSync(file), persist);
      if (persist) assert.equal(readFileSync(file, "utf8").trimEnd().split("\n").length, 2);
    }
    assert.deepEqual(seen, ["warning", "error", "warning", "error"]);
  });
});
