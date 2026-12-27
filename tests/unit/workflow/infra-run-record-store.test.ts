import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsModule, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  type WriteFileOptions,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultPersistenceFs, type PersistenceFsLayer } from "../../../src/workflow/infra/persistence/fs.js";
import { createRunPersistence, type PersistedRunState } from "../../../src/workflow/infra/persistence/run.js";
import { createRunRecordStore } from "../../../src/workflow/infra/persistence/record-store.js";
import { WorkflowManager } from "../../../src/workflow/manager/index.js";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";

function withFixture(fn: (cwd: string) => Promise<void> | void) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-dw-record-store-"));
    const home = mkdtempSync(join(tmpdir(), "pi-dw-record-home-"));
    try {
      await withFakeHomeAsync(home, async () => {
        await fn(cwd);
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  };
}

// logs（字符串数组）与 journal 一样走 arrays 单元格，用它承载增长/结果断言。
function state(runId: string, logs: string[] = []): PersistedRunState {
  return {
    runId,
    workflowName: "record-store-test",
    script: "export const meta = { name: 'record-store-test', description: 'test' }",
    args: { runId },
    status: "completed",
    phases: [],
    agents: [],
    logs,
    startedAt: "2026-09-20T00:00:00.000Z",
    updatedAt: "2026-09-20T00:00:00.000Z",
  };
}

function fsWith(overrides: Partial<PersistenceFsLayer>): PersistenceFsLayer {
  return { ...defaultPersistenceFs(), ...overrides };
}

function bytesOf(value: string | Uint8Array): number {
  return typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
}

test(
  "增长的日志追加写保持接近线性，而非重写整条记录",
  withFixture((cwd) => {
    const path = join(cwd, "run.json");
    let writeBytes = 0;
    const real = defaultPersistenceFs();
    const fs = fsWith({
      writeFileSync: ((file, data, options?: WriteFileOptions) => {
        writeBytes += bytesOf(data as string | Uint8Array);
        return real.writeFileSync(file, data as never, options as never);
      }) as PersistenceFsLayer["writeFileSync"],
    });
    const store = createRunRecordStore(fs);
    mkdirSync(cwd, { recursive: true });
    let bytesAt200 = 0;
    let current = state("growth");
    for (let i = 0; i < 400; i++) {
      current = { ...current, logs: [...current.logs, `entry-${i}-${"x".repeat(2048)}`] };
      store.save(path, current);
      if (i === 199) bytesAt200 = writeBytes;
    }
    assert.ok(bytesAt200 > 0);
    assert.ok(writeBytes / bytesAt200 < 2.5, `400 条目的写入必须保持次平方：${writeBytes}/${bytesAt200}`);
  }),
);

test(
  "追加成功但换头失败时已提交的头仍是权威；重试丢弃未提交尾巴",
  withFixture(async (cwd) => {
    const path = join(cwd, "run.json");
    const real = defaultPersistenceFs();
    let headRenames = 0;
    const fs = fsWith({
      renameSync: ((from, to) => {
        if (String(from) === `${path}.tmp` && String(to) === path && ++headRenames === 2)
          throw new Error("injected head rename failure");
        return real.renameSync(from, to);
      }) as PersistenceFsLayer["renameSync"],
    });
    const store = createRunRecordStore(fs);
    const first = state("commit-boundary", ["old"]);
    store.save(path, first);
    const failed = { ...first, logs: [...first.logs, "tail"] };
    assert.throws(() => store.save(path, failed), /injected head rename failure/);

    assert.deepEqual(store.read(path)?.logs, first.logs, "同一实例只能暴露旧的已提交头");
    const cold = createRunRecordStore(defaultPersistenceFs());
    assert.deepEqual(cold.read(path)?.logs, first.logs, "冷读者必须忽略未提交的尾巴");

    const retried = { ...first, logs: [...first.logs, "retry"] };
    store.save(path, retried);
    assert.deepEqual(createRunRecordStore(defaultPersistenceFs()).read(path)?.logs, retried.logs);
  }),
);

test(
  "截断或篡改已提交的事件会导致加载直接报错退出",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    const runsDir = workflowProjectPaths(cwd).runsDir;
    const truncatedId = "truncated-events";
    rp.save(state(truncatedId, ["value"]));
    const truncatedLog = join(runsDir, `${truncatedId}.json.events.jsonl`);
    truncateSync(truncatedLog, statSync(truncatedLog).size - 1);
    assert.equal(createRunPersistence(cwd).load(truncatedId), null);

    const modifiedId = "modified-events";
    rp.save(state(modifiedId, ["value"]));
    const modifiedLog = join(runsDir, `${modifiedId}.json.events.jsonl`);
    const raw = readFileSync(modifiedLog, "utf8");
    writeFileSync(modifiedLog, raw.replace("value", "tampered"), "utf8");
    assert.equal(createRunPersistence(cwd).load(modifiedId), null);
  }),
);

test(
  "非索引头的全量 JSON 主文件不再是合法记录：读回为空，保存直接报错",
  withFixture((cwd) => {
    const runsDir = workflowProjectPaths(cwd).runsDir;
    mkdirSync(runsDir, { recursive: true });
    const bare = state("bare-json", ["bare-entry"]);
    writeFileSync(join(runsDir, `${bare.runId}.json`), JSON.stringify(bare), "utf8");
    const rp = createRunPersistence(cwd);
    assert.equal(rp.load(bare.runId), null);
    assert.deepEqual(rp.list(), []);
    assert.throws(() => rp.save(bare), /Unsupported/);
  }),
);

test(
  "新列表与管理器构造不打开 100 份事件日志；详情访问只还原一份",
  withFixture(async (cwd) => {
    const rp = createRunPersistence(cwd);
    for (let i = 0; i < 100; i++) rp.save(state(`terminal-${i}`, [`result-${i}`]));

    let opens = 0;
    const real = defaultPersistenceFs();
    const fs = fsWith({
      openSync: ((...args) => {
        opens++;
        return real.openSync(...args);
      }) as PersistenceFsLayer["openSync"],
    });
    const fresh = createRunPersistence(cwd, fs);
    const listed = fresh.list();
    assert.equal(listed.length, 100);
    assert.equal(opens, 0, "list 必须只读头/预览，不打开事件日志");

    const manager = new WorkflowManager({ cwd });
    assert.equal(manager.listAllRuns().length, 100, "管理器构造/列表必须保留全部终态预览");

    assert.equal(listed[0]?.logs[0], `result-${listed[0]?.runId.split("-")[1]}`);
    assert.ok(opens > 0, "详情访问必须还原被选中的事件日志");
  }),
);

test(
  "元数据标记的置位与清除不打开事件日志，投递 ID 不匹配时保留标记",
  withFixture((cwd) => {
    const opens = { count: 0 };
    const real = defaultPersistenceFs();
    const fs = fsWith({
      openSync: ((...args) => {
        opens.count++;
        return real.openSync(...args);
      }) as PersistenceFsLayer["openSync"],
    });
    const rp = createRunPersistence(cwd, fs);
    const runId = "metadata-marker";
    rp.save(state(runId));
    opens.count = 0;
    assert.equal(
      rp.updateMetadata(runId, { pendingDelivery: { kind: "text", text: "hello", deliveryId: "d1" } }, { expectedSeq: 0 }),
      true,
    );
    assert.equal(opens.count, 0, "设置元数据不得还原事件日志");
    assert.equal(rp.load(runId)?.pendingDelivery?.deliveryId, "d1");
    opens.count = 0;

    assert.equal(rp.updateMetadata(runId, { pendingDelivery: undefined }, { expectedSeq: 0, expectedDeliveryId: "wrong" }), false);
    assert.equal(opens.count, 0, "不匹配的清除不得还原事件日志");
    assert.equal(rp.load(runId)?.pendingDelivery?.deliveryId, "d1");
    opens.count = 0;

    assert.equal(rp.updateMetadata(runId, { pendingDelivery: undefined }, { expectedSeq: 0, expectedDeliveryId: "d1" }), true);
    assert.equal(opens.count, 0, "清除元数据不得还原事件日志");
    assert.equal(rp.load(runId)?.pendingDelivery, undefined);
  }),
);

test(
  "delete 移除头、备份、临时文件与事件日志，随后 load 返回 null",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    const runId = "delete-record-store";
    rp.save(state(runId));
    rp.save({ ...state(runId), logs: ["second"] }); // 第二次保存才产生 .bak 镜像
    const path = join(workflowProjectPaths(cwd).runsDir, `${runId}.json`);
    writeFileSync(`${path}.tmp`, "stale tmp", "utf8");
    assert.ok(existsSync(path));
    assert.ok(existsSync(`${path}.bak`));
    assert.ok(existsSync(`${path}.events.jsonl`));
    assert.equal(rp.delete(runId), true);
    for (const candidate of [path, `${path}.bak`, `${path}.tmp`, `${path}.events.jsonl`])
      assert.equal(existsSync(candidate), false, `${candidate} 应被删除`);
    assert.equal(rp.load(runId), null);
  }),
);

test(
  "缓存超过八条后逐出旧记录，调用方改动手中的副本绝不污染缓存",
  withFixture(async (cwd) => {
    const real = defaultPersistenceFs();
    const paths = Array.from({ length: 10 }, (_, i) => join(cwd, `cache-${i}.json`));
    const writer = createRunRecordStore(real);
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      assert.ok(path);
      writer.save(path, state(`cache-${i}`, [`v${i}`]));
    }

    let opens = 0;
    const fs = fsWith({
      openSync: ((...args) => {
        opens++;
        return real.openSync(...args);
      }) as PersistenceFsLayer["openSync"],
    });
    const store = createRunRecordStore(fs);
    const firstPath = paths[0];
    assert.ok(firstPath);
    const first = store.read(firstPath);
    assert.ok(first);
    first.script = "caller mutation";
    first.logs.push("caller");
    const unchanged = store.read(firstPath);
    assert.ok(unchanged);
    assert.notEqual(unchanged.script, "caller mutation");
    assert.equal(unchanged.logs.length, 1);
    opens = 0;
    for (let i = 1; i < paths.length; i++) {
      const path = paths[i];
      assert.ok(path);
      store.read(path);
    }
    opens = 0;
    assert.equal(store.read(firstPath)?.script, state("cache-0").script);
    assert.ok(opens > 0, "超出缓存容量后最旧的条目必须重新还原");
  }),
);

test(
  "提交后改动 save 的入参不会改变已提交的记录",
  withFixture(async (cwd) => {
    const path = join(cwd, "input-isolation.json");
    const store = createRunRecordStore(defaultPersistenceFs());
    const input = state("input-isolation", ["original"]);
    store.save(path, input);
    input.script = "mutated after save";
    input.args = { changed: true };
    input.logs[0] = "changed";
    const loaded = createRunRecordStore(defaultPersistenceFs()).read(path);
    assert.equal(loaded?.script, "export const meta = { name: 'record-store-test', description: 'test' }");
    assert.deepEqual(loaded?.args, { runId: "input-isolation" });
    assert.deepEqual(loaded?.logs, ["original"]);
  }),
);

test(
  "启动恢复与元数据路由绝不打开历史事件日志",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    for (let i = 0; i < 30; i++) rp.save(state(`history-${i}`, ["x".repeat(65536)]));
    rp.save({
      ...state("orphan", ["PAID_RESULT"]),
      status: "running",
      sessionId: "old",
      agents: [{ id: 1, label: "interrupted", prompt: "p", status: "running" }],
      pendingDelivery: { kind: "complete", deliveryId: "pending" },
    });
    const original = fsModule.openSync;
    let opens = 0;
    fsModule.openSync = ((path, ...args) => {
      if (String(path).endsWith(".events.jsonl") && args[0] === "r") opens++;
      return original(path, ...args);
    }) as typeof original;
    syncBuiltinESMExports();
    try {
      const manager = new WorkflowManager({ cwd, sessionId: "old" });
      assert.equal(manager.listAllRuns().length, 31);
      manager.adoptLiveRunsToSession("new", "old");
      manager.recordAutoReattachAttempts("orphan", 2);
      assert.equal(opens, 0, "启动、归属与计数更新必须只读索引头");
    } finally {
      fsModule.openSync = original;
      syncBuiltinESMExports();
    }
    const persisted = createRunPersistence(cwd).load("orphan");
    assert.equal(persisted?.status, "aborted");
    assert.equal(persisted?.errorCode, "WORKFLOW_INTERRUPTED");
    assert.equal(persisted?.agents[0].status, "skipped");
    assert.equal(persisted?.agents[0].error, "interrupted");
    assert.equal(persisted?.logs[0], "PAID_RESULT");
    assert.equal(persisted?.sessionId, "new");
    assert.equal(persisted?.autoReattachAttempts, 2);
  }),
);

test("无主租约的 detached 运行在启动校正时结算未收尾 agent，保留恢复诊断", withFixture((cwd) => {
  const disk = createRunPersistence(cwd);
  const runId = "unowned-detached";
  const initial = {
    ...state(runId, ["keep history"]),
    status: "detached" as const, pauseReason: "recovery_confirmation", recoveryCallId: `${runId}:1`,
    agents: [{ id: 1, label: "orphan", prompt: "p", status: "running" as const }],
  };
  disk.save(initial);
  const owner = disk.acquireRunLease(runId)!;
  try {
    new WorkflowManager({ cwd });
    assert.deepEqual(disk.loadCommitted(runId), initial);
  } finally { disk.releaseRunLease(owner); }
  const manager = new WorkflowManager({ cwd });
  const migrated = disk.loadCommitted(runId)!;
  assert.equal(migrated.status, "detached");
  assert.equal(migrated.pauseReason, initial.pauseReason);
  assert.equal(migrated.recoveryCallId, initial.recoveryCallId);
  assert.equal(migrated.agents[0].errorCode, "WORKFLOW_INTERRUPTED");
  assert.deepEqual(migrated.logs, initial.logs);
  assert.deepEqual(manager.control("resume", runId), { kind: "rejected", reason: "NOT_LOCAL" });
}));
test(
  "写互斥拒绝第二个写者，并在失败后释放",
  withFixture((cwd) => {
    const first = createRunPersistence(cwd);
    first.save(state("mutex"));
    const lock = join(first.getRunsDir(), "mutex.json.write-lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "foreign" }));
    assert.throws(() => first.save({ ...state("mutex"), script: "must not commit" }), /EEXIST/);
    assert.equal(first.load("mutex")?.script, state("mutex").script);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "foreign");
  }),
);

test(
  "缓存读取拒绝被篡改的提交哈希与不支持的将来格式头",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    rp.save(state("tampered-head"));
    const path = join(rp.getRunsDir(), "tampered-head.json");
    const head = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...head, hash: "invalid" }));
    assert.equal(rp.load("tampered-head"), null);
    writeFileSync(path, JSON.stringify({ ...head, format: "pi-workflow-run-v99" }));
    assert.equal(rp.load("tampered-head"), null);
    assert.throws(() => rp.save(state("tampered-head")), /Unsupported/);
  }),
);

test(
  "大段待投递文本不进索引头，只在投递时读取",
  withFixture((cwd) => {
    const text = "large error details ".repeat(10000);
    const rp = createRunPersistence(cwd);
    rp.save({ ...state("large-marker"), pendingDelivery: { kind: "text", text, deliveryId: "marker" } });
    const head = readFileSync(join(rp.getRunsDir(), "large-marker.json"), "utf8");
    assert.ok(head.length < 5000);
    assert.ok(!head.includes("large error details"));
    let opens = 0;
    const real = defaultPersistenceFs();
    const fresh = createRunPersistence(cwd, {
      openSync: ((...args) => {
        opens++;
        return real.openSync(...args);
      }) as typeof real.openSync,
    });
    const marker = fresh.list()[0].pendingDelivery;
    assert.equal(marker?.deliveryId, "marker");
    assert.equal(opens, 0);
    assert.equal(marker?.kind === "text" ? marker.text : undefined, text);
    assert.equal(opens, 1);
  }),
);

test(
  "结果产物可直接阅读，并随其运行一起删除",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    rp.save(state("export"));
    const result = { longAnswer: "result ".repeat(2000) };
    const path = rp.exportResult?.("export", result);
    assert.ok(path);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { runId: "export", result });
    assert.equal(rp.exportResult?.("export", result), path);
    assert.equal(rp.list().length, 1, "产物不会被索引成额外的运行");
    assert.equal(rp.delete("export"), true);
    assert.equal(existsSync(path), false);
    assert.throws(() => rp.exportResult?.("export", result), /disappeared/);
  }),
);

test(
  "对象单元格的变更保留删除、数组、null 与阶段预算",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    const first = {
      ...state("object-cells"),
      args: { a: 1, b: [1, 2] },
      phaseBudgets: { a: { budget: 10, startSpent: 0 } },
    };
    rp.save(first);
    rp.save({
      ...first,
      args: { b: null, c: "new" },
      phaseBudgets: { ...first.phaseBudgets, b: { budget: 20, startSpent: 4 } },
    });
    const next = createRunPersistence(cwd).load(first.runId);
    assert.deepEqual(next?.args, { b: null, c: "new" });
    assert.deepEqual(next?.phaseBudgets, { a: { budget: 10, startSpent: 0 }, b: { budget: 20, startSpent: 4 } });
    const events = readFileSync(join(rp.getRunsDir(), `${first.runId}.json.events.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(Object.keys(events[1].delta.objects.phaseBudgets.set), ["b"]);
  }),
);

test(
  "死写者回收排除并发收割者，并能恢复死掉的收割者",
  withFixture((cwd) => {
    const real = defaultPersistenceFs();
    const base = createRunPersistence(cwd);
    base.save(state("reapers"));
    const lock = join(base.getRunsDir(), "reapers.json.write-lock");
    writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: "dead" }));
    const guard = `${lock}.reap-${createHash("sha256").update(`${lock}\0dead`).digest("hex")}`;
    writeFileSync(guard, JSON.stringify({ pid: 2147483647, token: "dead-reaper" }));
    let tested = false;
    const first = createRunPersistence(cwd, {
      linkSync: ((from, to) => {
        real.linkSync(from, to);
        if (String(to) === guard && !tested) {
          tested = true;
          assert.throws(() => base.save(state("reapers")), /EEXIST/);
          assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "dead");
        }
      }) as typeof real.linkSync,
    });
    first.save({ ...state("reapers"), script: "second-attempt" });
    assert.ok(tested);
    assert.equal(base.load("reapers")?.script, "second-attempt");
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(guard), false);
  }),
);

test(
  "陈旧观察不能删掉新认领的存活写互斥",
  withFixture((cwd) => {
    const real = defaultPersistenceFs();
    const base = createRunPersistence(cwd);
    base.save(state("replacement-owner"));
    const lock = join(base.getRunsDir(), "replacement-owner.json.write-lock");
    writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: "stale" }));
    let replaced = false;
    const contender = createRunPersistence(cwd, {
      linkSync: ((from, to) => {
        if (String(to).startsWith(`${lock}.reap-`) && !replaced) {
          replaced = true;
          // 本竞争者读出旧的死主身份后被暂停期间，另一个写者已回收并
          // 认领了原来的互斥。
          writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "new-live-owner" }));
        }
        real.linkSync(from, to);
      }) as typeof real.linkSync,
    });
    assert.throws(() => contender.save(state("replacement-owner")), /EEXIST/);
    assert.ok(replaced);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).token, "new-live-owner");
  }),
);

test(
  "三类头部/日志损坏都在读侧报错，绝不静默重放更旧前缀",
  withFixture((cwd) => {
    const rp = createRunPersistence(cwd);
    const runsDir = workflowProjectPaths(cwd).runsDir;
    const headPath = (id: string) => join(runsDir, `${id}.json`);
    const logPath = (id: string) => join(runsDir, `${id}.json.events.jsonl`);
    const readHead = (id: string) => JSON.parse(readFileSync(headPath(id), "utf8")) as Record<string, unknown>;

    // ① 链断裂：第二条的 previous 指向不存在的哈希（JSON 合法、链不合法）。
    const chainId = "broken-chain";
    rp.save(state(chainId, ["a"]));
    rp.save(state(chainId, ["a", "b"]));
    const lines = readFileSync(logPath(chainId), "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 2, "两次保存应留下两条增量");
    const second = JSON.parse(lines[1]) as { previous: string };
    // 长度必须一致：短了会先撞上「日志被截断」，测不到链检查。
    const brokenPrevious = `${second.previous[0] === "0" ? "1" : "0"}${second.previous.slice(1)}`;
    writeFileSync(
      logPath(chainId),
      `${lines[0]}\n${JSON.stringify({ ...second, previous: brokenPrevious })}\n`,
      "utf8",
    );
    assert.throws(
      () => createRunRecordStore(defaultPersistenceFs()).read(headPath(chainId)),
      /Invalid run log chain/,
    );

    // ② 提交边界非法：bytes 不是正安全整数。validateRecord 先一步拒绝头部，
    // hydrate 里那句 "Invalid run commit boundary" 是第二层护栏（读路径到不了）。
    const boundaryId = "bad-boundary";
    rp.save(state(boundaryId, ["a"]));
    writeFileSync(headPath(boundaryId), JSON.stringify({ ...readHead(boundaryId), bytes: 0 }), "utf8");
    assert.throws(
      () => createRunRecordStore(defaultPersistenceFs()).read(headPath(boundaryId)),
      /Invalid run record head/,
    );

    // ③ 提交边界指向半行：边界内的内容不以换行结尾。
    const partialId = "partial-entry";
    rp.save(state(partialId, ["a"]));
    writeFileSync(headPath(partialId), JSON.stringify({ ...readHead(partialId), bytes: 1 }), "utf8");
    assert.throws(
      () => createRunRecordStore(defaultPersistenceFs()).read(headPath(partialId)),
      /Incomplete committed run entry/,
    );

    // 三者的对外表现一致：持久化层把损坏读成「无记录」，而不是返回半份状态。
    assert.equal(createRunPersistence(cwd).load("broken-chain"), null);
    assert.equal(createRunPersistence(cwd).load("bad-boundary"), null);
    assert.equal(createRunPersistence(cwd).load("partial-entry"), null);
  }),
);
