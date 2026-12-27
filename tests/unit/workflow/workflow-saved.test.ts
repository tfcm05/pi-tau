import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import test from "node:test";
import { workflowProjectPaths } from "../../../src/workflow/infra/persistence/layout.js";
import { SAVED_WORKFLOW_NAME_RULE, createWorkflowStorage } from "../../../src/workflow/infra/persistence/saved.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

/**
 * Run tests with HOME overridden to a temp directory so the user-level
 * saved workflows directory (~/.pi/workflows/saved) is isolated.
 */
/** 单层存储时代的旧项目级位置；写路径绝不能再落到这里。 */
const WORKFLOW_SAVED_DIR = ".pi/workflows/saved";

test(
  "createWorkflowStorage save creates directory and file",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const saved = storage.save({
      name: "test-wf",
      description: "A test workflow",
      script: "export const meta = { name: 'test', description: 'test' }",
    });
    assert.equal(saved.name, "test-wf");
    assert.equal(saved.source, "project");
    assert.ok(saved.path.endsWith("test-wf.json"), "should end with test-wf.json");
    assert.ok(saved.savedAt, "should have savedAt timestamp");
    const dir = workflowProjectPaths(cwd).savedDir;
    assert.ok(existsSync(dir), "project saved dir should exist");
    assert.ok(existsSync(join(dir, "test-wf.json")), "file should exist");
    assert.equal(existsSync(join(cwd, WORKFLOW_SAVED_DIR)), false, "legacy project saved dir should not be created");
  }),
);

test(
  "createWorkflowStorage save to user location",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const saved = storage.save(
      {
        name: "user-wf",
        description: "User workflow",
        script: "export const meta = { name: 'u', description: 'u' }",
      },
      "user",
    );
    assert.equal(saved.source, "user");
    assert.ok(saved.path.includes(`.pi${sep}workflows${sep}saved`), "should contain .pi/workflows/saved");
  }),
);

test(
  "createWorkflowStorage load returns project workflow (takes precedence)",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({
      name: "shared",
      description: "Project version",
      script: "project script",
    });
    storage.save(
      {
        name: "shared",
        description: "User version",
        script: "user script",
      },
      "user",
    );
    const loaded = storage.load("shared");
    assert.ok(loaded, "should load");
    assert.equal(loaded?.script, "project script", "project should take precedence");
  }),
);

test(
  "createWorkflowStorage load returns null for nonexistent workflow",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const loaded = storage.load("nonexistent");
    assert.equal(loaded, null);
  }),
);

test(
  "createWorkflowStorage load returns user workflow when no project version exists",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save(
      {
        name: "user-only",
        description: "Only in user",
        script: "user script",
      },
      "user",
    );
    const loaded = storage.load("user-only");
    assert.ok(loaded, "should load successfully");
    assert.equal(loaded?.script, "user script");
    assert.equal(loaded?.source, "user");
  }),
);

test(
  "createWorkflowStorage ignores the pre-2.0 project saved dir",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const legacyProjectDir = join(cwd, WORKFLOW_SAVED_DIR);
    mkdirSync(legacyProjectDir, { recursive: true });
    writeFileSync(
      join(legacyProjectDir, "shared.json"),
      JSON.stringify({
        name: "shared",
        description: "Legacy project version",
        script: "legacy project script",
        savedAt: "2024-01-01T00:00:00.000Z",
        path: join(legacyProjectDir, "shared.json"),
      }),
      "utf-8",
    );
    storage.save(
      {
        name: "shared",
        description: "User version",
        script: "user script",
      },
      "user",
    );

    // 项目层曾一度是 <cwd>/.pi/workflows/saved，2.0.0 起改为按项目哈希目录；
    // 旧位置不再被读取，load/list 都只应看到用户层这一行。
    const loaded = storage.load("shared");
    assert.equal(loaded?.script, "user script");
    assert.equal(loaded?.source, "user");
    assert.deepEqual(
      storage.list().map((w) => w.script),
      ["user script"],
    );
  }),
);

test(
  "createWorkflowStorage list combines project and user workflows sorted by name",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "b-project", description: "b", script: "b" });
    storage.save({ name: "a-project", description: "a", script: "a" });
    storage.save({ name: "c-user", description: "c", script: "c" }, "user");

    const list = storage.list();
    assert.equal(list.length, 3);
    assert.equal(list[0].name, "a-project");
    assert.equal(list[1].name, "b-project");
    assert.equal(list[2].name, "c-user");
  }),
);

test(
  "createWorkflowStorage list returns empty array when no workflows saved",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const list = storage.list();
    assert.deepEqual(list, []);
  }),
);

test(
  "createWorkflowStorage delete removes project workflow",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "to-delete", description: "d", script: "d" });
    assert.ok(storage.load("to-delete"), "load() should succeed");
    const deleted = storage.delete("to-delete");
    assert.equal(deleted, true);
    assert.equal(storage.load("to-delete"), null);
  }),
);

test(
  "createWorkflowStorage delete returns false for nonexistent",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    assert.equal(storage.delete("no-such"), false);
  }),
);

test(
  "createWorkflowStorage delete removes from one location only",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "both", description: "p", script: "p" });
    storage.save({ name: "both", description: "u", script: "u" }, "user");
    assert.ok(storage.load("both"), "load() should succeed");
    // Delete only from project
    const deleted = storage.delete("both", "project");
    assert.equal(deleted, true);
    // User version should still exist
    const userVersion = storage.load("both");
    assert.ok(userVersion, "user version should still exist");
    assert.equal(userVersion?.source, "user");
  }),
);

test(
  "createWorkflowStorage save preserves parameters",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const saved = storage.save({
      name: "param-wf",
      description: "Has params",
      script: "export const meta = { name: 'p', description: 'p' }",
      parameters: {
        input: { type: "string", description: "Input value", required: true },
        limit: { type: "number", description: "Max results", default: 10 },
      },
    });
    assert.ok(saved.parameters, "parameters should be truthy");
    assert.equal(saved.parameters?.input.type, "string");
    assert.equal(saved.parameters?.input.required, true);
    assert.equal(saved.parameters?.limit.default, 10);

    const loaded = storage.load("param-wf");
    assert.deepEqual(loaded?.parameters, saved.parameters);
  }),
);

test(
  "createWorkflowStorage rejects path-unsafe workflow names",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    assert.throws(
      () => storage.save({ name: "../escape", description: "bad", script: "bad" }),
      (error: unknown) => error instanceof Error && error.message === SAVED_WORKFLOW_NAME_RULE,
    );
    assert.equal(storage.load("../escape"), null);
    assert.equal(storage.delete("../escape"), false);
    assert.equal(existsSync(join(workflowProjectPaths(cwd).rootDir, "escape.json")), false);
  }),
);

test(
  "createWorkflowStorage file contents are valid JSON with expected fields",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({
      name: "check-json",
      description: "desc",
      script: "export const meta = { name: 'c', description: 'c' }",
    });
    const filePath = join(workflowProjectPaths(cwd).savedDir, "check-json.json");
    const raw = JSON.parse(readFileSync(filePath, "utf-8"));
    assert.equal(raw.name, "check-json");
    assert.equal(raw.description, "desc");
    assert.equal(raw.script, "export const meta = { name: 'c', description: 'c' }");
    assert.ok(raw.savedAt, "savedAt should be truthy");
    assert.ok(raw.path, "path should be truthy");
  }),
);

test(
  "createWorkflowStorage handles corrupted files gracefully",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const projectDir = workflowProjectPaths(cwd).savedDir;
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "corrupted.json"), "not valid json{{{");

    const loaded = storage.load("corrupted");
    assert.equal(loaded, null, "corrupted file returns null");
    const list = storage.list();
    assert.ok(Array.isArray(list), "list should be an array");
    assert.equal(list.length, 0); // only corrupted file
  }),
);

test(
  "createWorkflowStorage skips legacy files with unsafe workflow names",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const projectDir = workflowProjectPaths(cwd).savedDir;
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, "unsafe.json"),
      JSON.stringify({
        name: "../unsafe",
        description: "unsafe",
        script: "unsafe",
        savedAt: "2024-01-01T00:00:00.000Z",
        path: join(projectDir, "unsafe.json"),
      }),
      "utf-8",
    );

    assert.deepEqual(storage.list(), []);
  }),
);

// ═══════════════════════════════════════════════════════════════════════════
// Write safety: atomic write-with-backup + corrupt-file recovery, unified
// with persistence/run.ts via persistence/fs.ts (previously saved-workflow
// writes were a plain writeFileSync with no backup/recovery).
// ═══════════════════════════════════════════════════════════════════════════

test(
  "createWorkflowStorage save writes atomically (tmp+rename, no leftover .tmp) and leaves a .bak",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "atomic-wf", description: "d", script: "s" });
    const path = join(workflowProjectPaths(cwd).savedDir, "atomic-wf.json");
    assert.ok(existsSync(path), "primary written");
    assert.ok(existsSync(`${path}.bak`), ".bak written");
    assert.equal(existsSync(`${path}.tmp`), false, "no leftover .tmp");
  }),
);

test(
  "createWorkflowStorage save survives a simulated crash mid-write: a rename that never completes leaves the previous good file intact",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd, {
      // Simulate a crash between the .tmp write and the rename: the .tmp
      // lands on disk but the atomic rename into place never happens. The
      // previously-saved good primary must still be there and loadable —
      // exactly the property tmp+rename is supposed to give us.
      renameSync: () => {
        throw new Error("simulated crash before rename completed");
      },
    });
    const goodStorage = createWorkflowStorage(cwd);
    goodStorage.save({ name: "crash-wf", description: "good version", script: "good script" });

    assert.throws(() => storage.save({ name: "crash-wf", description: "new version", script: "new script" }));

    // The primary file must be untouched — still the last good save.
    const reloaded = goodStorage.load("crash-wf");
    assert.equal(reloaded?.description, "good version", "primary is unaffected by the failed rename");
    assert.equal(reloaded?.script, "good script");
  }),
);

test(
  "createWorkflowStorage load falls back to .bak when the primary is corrupt",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "corrupt-recovery", description: "good", script: "good script" });
    const path = join(workflowProjectPaths(cwd).savedDir, "corrupt-recovery.json");
    writeFileSync(path, "{ truncated by a crash", "utf-8");

    const loaded = storage.load("corrupt-recovery");
    assert.ok(loaded, "load falls back to the intact .bak");
    assert.equal(loaded?.script, "good script");
  }),
);

test(
  "createWorkflowStorage delete removes the .bak sidecar too",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "del-bak", description: "d", script: "s" });
    const path = join(workflowProjectPaths(cwd).savedDir, "del-bak.json");
    assert.ok(existsSync(`${path}.bak`), ".bak exists before delete");
    storage.delete("del-bak");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(`${path}.bak`), false, ".bak cleaned up too");
  }),
);

// ═══════════════════════════════════════════════════════════════════════════
// Unguarded directory read: list() must degrade to "no files" for a missing
// or unreadable directory instead of throwing (same guard persistence/run.ts
// uses, via the shared listJsonFilesSafe()).
// ═══════════════════════════════════════════════════════════════════════════

test(
  "createWorkflowStorage list returns empty (not throw) when a saved-workflow directory is unreadable",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd, {
      readdirSync: () => {
        throw new Error("EACCES: permission denied, scandir");
      },
    });
    // Make sure the directory actually exists, so the throwing readdirSync
    // path (not the pre-existing existsSync-false path) is what's exercised.
    mkdirSync(workflowProjectPaths(cwd).savedDir, { recursive: true });

    assert.deepEqual(storage.list(), [], "an unreadable directory degrades to an empty list, not a thrown error");
  }),
);

test(
  "createWorkflowStorage list returns empty for a project directory that was never created",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    assert.equal(existsSync(workflowProjectPaths(cwd).savedDir), false, "directory really doesn't exist yet");
    assert.deepEqual(storage.list(), []);
  }),
);

// ─── 同名覆盖不得毁掉旧版（.bak 是版本历史，不是崩溃镜像） ──────────────────────
//
// 现有那条只断言 ".bak 存在"。但 `.bak` 里装什么才是关键：如果装的是刚才写进去
// 的**新**内容（崩溃镜像语义），那么一次误覆盖之后，旧版和新版都变成同一份——
// 旧脚本彻底消失且无从恢复。下面两条先写成会失败的测试。

test(
  "同名覆盖保存后，.bak 里是**旧**版本（而不是刚写进去的新内容的镜像）",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "overwrite-wf", description: "v1", script: "script-v1" });
    // 误用同名再存一次。
    storage.save({ name: "overwrite-wf", description: "v2", script: "script-v2" });

    const loaded = storage.load("overwrite-wf");
    assert.equal(loaded?.script, "script-v2", "主文件是新版");

    const path = join(workflowProjectPaths(cwd).savedDir, "overwrite-wf.json");
    const backup = JSON.parse(readFileSync(`${path}.bak`, "utf8")) as { script?: string; description?: string };
    assert.equal(
      backup.script,
      "script-v1",
      "旧版必须可从 .bak 找回——否则一次同名覆盖就把旧脚本抹掉且零字节可恢复",
    );
  }),
);

test(
  ".bak 只在旧版可解析时才被覆盖（损坏的主文件不得污染备份）",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "poison-wf", description: "v1", script: "script-v1" });
    const path = join(workflowProjectPaths(cwd).savedDir, "poison-wf.json");
    assert.equal(
      (JSON.parse(readFileSync(`${path}.bak`, "utf8")) as { script?: string }).script,
      "script-v1",
      "precondition: v1 已进 .bak",
    );

    // 主文件被外部写坏。
    writeFileSync(path, "{ not json at all", "utf8");

    storage.save({ name: "poison-wf", description: "v2", script: "script-v2" });
    const backup = JSON.parse(readFileSync(`${path}.bak`, "utf8")) as { script?: string };
    assert.equal(
      backup.script,
      "script-v1",
      "损坏的旧版不是可恢复的版本：此时应保留上一份好的备份，而不是把垃圾复制进去",
    );
  }),
);

test(
  "保存后的记录可按名重新读回（来源分层持久化）",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    const saved = storage.save({ name: "manual-wf", description: "m", script: "s" });
    assert.equal(saved.source, "project");
    const reloaded = storage.load("manual-wf");
    assert.equal(reloaded?.script, "s");
    assert.deepEqual(
      storage.list().map((w) => [w.name, w.source]),
      [["manual-wf", "project"]],
    );
  }),
);

test(
  "user 层保存同样携带来源",
  withIsolatedHome(async (cwd) => {
    const storage = createWorkflowStorage(cwd);
    storage.save({ name: "global-wf", description: "g", script: "s" }, "user");
    const reloaded = storage.load("global-wf");
    assert.equal(reloaded?.source, "user");
  }),
);
