/**
 * 已保存 workflow 的**发布来源收敛**。
 *
 * 「已保存的工作流」是保存动作的产物，而不是 `saved/` 目录里出现的 JSON 文件。判定点只有一处：
 * `createWorkflowStorage()` 的读回路径（`load()` / `list()`），而所有命名解析面都建在它之上——
 * `workflow` 工具的 `name`、嵌套 `workflow()` 的 `loadSavedWorkflow`、按名解析入口。
 * 因此这里逐条钉住那几条解析面的**同一个**事实，而不是分别测每个调用方。
 *
 * 判定依据（见 `src/workflow/infra/persistence/saved.ts` 顶部）是保存动作与正文同一次原子写入的发布标记：
 *
 * - 标记的 format/kind/at/digest 与文件内联正文一致 ⇒ 命名工作流；
 * - 其余记录（包括无标记的旧格式）⇒ 不成命令，也不遮蔽内置。
 *
 * 这套判定是本扩展的**来源模型，不是文件系统认证**：能写 `saved/` 的人可以照抄标记。它挡的是
 * 「顺手放个 JSON 就改了命名空间」，不对写权限持有者声称真伪鉴别。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SAVED_WORKFLOW_PUBLICATION_FORMAT,
  createWorkflowStorage,
  type WorkflowStorage,
} from "../../../src/workflow/infra/persistence/saved.js";
import { workflowProjectPaths, workflowUserSavedDir } from "../../../src/workflow/infra/persistence/layout.js";
import { BUILTIN_WORKFLOW_NAMES, resolveWorkflowInvocation } from "../../../src/workflow/patterns/builtin.js";
import { resolveNestedWorkflowScript } from "../../../src/workflow/dispatch/value.js";
import { createWorkflowTool } from "../../../src/workflow/commands/tools/workflow.js";
import { withFakeHomeAsync } from "../../helpers/fake-home.js";

const SCRIPT = `export const meta = { name: 'probe', description: 'probe' }\nawait agent('x')\nreturn { ok: true }`;
const SHADOW_SCRIPT = `export const meta = { name: 'shadow', description: 'shadow' }\nawait agent('y')\nreturn { mut: true }`;

/**
 * 一个隔离的 HOME + cwd。所有用例都经过真实 `createWorkflowStorage()`，不注入 fs 覆盖：
 * 这里要验的正是「盘上字节 → 命名工作流」的判定，mock 掉写盘会把被验的东西删掉。
 */
async function withStorage(fn: (ctx: { cwd: string; storage: WorkflowStorage; projectDir: string }) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "saved-pub-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "saved-pub-cwd-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const storage = createWorkflowStorage(cwd);
      await fn({ cwd, storage, projectDir: workflowProjectPaths(cwd).savedDir });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** 手放的记录：完全由测试直接写字节，不经过任何保存动作。 */
function writeRaw(dir: string, name: string, record: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(record, null, 2), "utf8");
  return path;
}

function savedPathFor(dir: string, name: string): string {
  return join(dir, `${name}.json`);
}

// ─── 来源事实：保存动作写标记，显式保存之后才可解析 ────────────────────────────

test("显式保存：正文与发布标记同一次写入落地，且读回即命名工作流", async () => {
  await withStorage(async ({ storage }) => {
    const saved = storage.save({ name: "alpha", description: "d", script: SCRIPT });
    const onDisk = JSON.parse(readFileSync(saved.path, "utf8")) as {
      publication?: { format?: string; kind?: string; at?: string; digest?: string };
      savedAt?: string;
    };

    assert.equal(onDisk.publication?.format, SAVED_WORKFLOW_PUBLICATION_FORMAT, "标记必须带格式标识");
    assert.equal(onDisk.publication?.kind, "save", "显式保存的来源是 save");
    assert.equal(onDisk.publication?.at, onDisk.savedAt, "标记与正文属于同一次提交");
    assert.match(onDisk.publication?.digest ?? "", /^[0-9a-f]{64}$/, "标记必须封住正文");

    const loaded = storage.load("alpha");
    assert.ok(loaded, "提交后的记录必须能按名解析");
    assert.equal(loaded.script, SCRIPT);
    assert.deepEqual(
      storage.list().map((w) => w.name),
      ["alpha"],
    );
  });
});

test("手写记录（无标记、无 savedAt）完全不可见：load 为 null、list 为空", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    writeRaw(projectDir, "handmade", { name: "handmade", description: "h", script: SCRIPT });
    assert.equal(storage.load("handmade"), null, "没有保存动作就没有命名工作流");
    assert.deepEqual(storage.list(), [], "手放的文件不得出现在已保存项里");
  });
});

test("只有 savedAt 而没有发布标记的记录不进入命名解析", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    writeRaw(projectDir, "shared", {
      name: "shared",
      description: "hand",
      script: SHADOW_SCRIPT,
      savedAt: "2026-02-02T02:02:02.000Z",
    });
    assert.equal(storage.load("shared"), null, "手写记录不得占据命名空间");
    assert.deepEqual(storage.list(), [], "也不出现在列表里");
  });
});

test("旧版保存记录不自动兼容：显式保存之后才可解析", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    const legacy = { name: "legacy-row", description: "old", script: SCRIPT };
    const path = writeRaw(projectDir, legacy.name, {
      ...legacy,
      savedAt: "2024-01-01T00:00:00.000Z",
      path: savedPathFor(projectDir, legacy.name),
    });
    const before = readFileSync(path, "utf8");
    assert.equal(storage.load(legacy.name), null);
    assert.deepEqual(storage.list(), []);
    assert.equal(readFileSync(path, "utf8"), before, "读取不会迁移或删除文件");

    storage.save(legacy);
    assert.equal(storage.load(legacy.name)?.script, legacy.script);
    assert.deepEqual(storage.list().map((w) => w.name), [legacy.name]);
    assert.equal(readFileSync(`${path}.bak`, "utf8"), before);
  });
});

test("不认识的发布格式不进入命名解析", async () => {
  await withStorage(async ({ storage }) => {
    const saved = storage.save({ name: "unknown-version", description: "d", script: SCRIPT });
    const raw = JSON.parse(readFileSync(saved.path, "utf8"));
    raw.publication.format = "pi-workflow-saved/2";
    writeFileSync(saved.path, JSON.stringify(raw), "utf8");
    assert.equal(storage.load(saved.name), null);
    assert.deepEqual(storage.list(), []);
  });
});

test("发布后手改正文 ⇒ digest 失效，记录不再是命名工作流", async () => {
  await withStorage(async ({ storage }) => {
    const saved = storage.save({ name: "sealed", description: "d", script: SCRIPT });
    const raw = JSON.parse(readFileSync(saved.path, "utf8")) as Record<string, unknown>;
    raw.script = SHADOW_SCRIPT; // 只改正文，不重算标记
    writeFileSync(saved.path, JSON.stringify(raw, null, 2), "utf8");

    assert.equal(storage.load("sealed"), null, "封条对不上就不再是发布产物");
    assert.deepEqual(storage.list(), [], "也不出现在列表里");
  });
});

test("标记与正文的来源不符（kind 对不上）⇒ 不认", async () => {
  await withStorage(async ({ storage }) => {
    const saved = storage.save({ name: "kindless", description: "d", script: SCRIPT });
    const raw = JSON.parse(readFileSync(saved.path, "utf8")) as { publication?: { kind?: string } };
    raw.publication!.kind = "plan"; // 正文 origin 仍是 manual
    writeFileSync(saved.path, JSON.stringify(raw, null, 2), "utf8");
    assert.equal(storage.load("kindless"), null);
  });
});

test("文件名与记录自称的名字不一致 ⇒ 拒绝（按名删除/改名不能碰到别的文件）", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    const saved = storage.save({ name: "claimed", description: "d", script: SCRIPT });
    const raw = JSON.parse(readFileSync(saved.path, "utf8"));
    writeRaw(projectDir, "actual", raw);
    assert.equal(storage.load("claimed")?.script, SCRIPT);
    assert.equal(storage.load("actual"), null, "有效标记不能让记录占据另一个文件名");
    assert.deepEqual(storage.list().map((w) => w.name), ["claimed"]);
  });
});

test("旧版 scriptPath 形态（脚本在同目录伴生文件、无标记）⇒ 不移入命名解析", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, "sibling.js"), SHADOW_SCRIPT, "utf8");
    writeRaw(projectDir, "pointer", {
      name: "pointer",
      description: "d",
      scriptPath: "sibling.js",
      savedAt: "2024-01-01T00:00:00.000Z",
      path: savedPathFor(projectDir, "pointer"),
    });
    assert.equal(
      storage.load("pointer"),
      null,
      "脚本在已发布正文之外，任何保存之后换掉伴生文件都能改工作流——不进命名解析",
    );
  });
});

// ─── 解析面收敛：工具 name / 嵌套 workflow() / 斜杠命令 ───────────────────────

test("已发布的同名工作流：在所有解析面仍然优先于内置（优先级未被削弱）", async () => {
  await withStorage(async ({ cwd, storage }) => {
    storage.save({ name: "deep-research", description: "mine", script: SHADOW_SCRIPT });

    const viaName = resolveWorkflowInvocation("deep-research", { question: "q" }, { storage, cwd });
    assert.equal(viaName?.script, SHADOW_SCRIPT, "已保存的同名工作流仍按名优先");

    // 嵌套 workflow() 走的是同一个 load()：已保存的名字同样可解析。
    assert.equal(
      resolveNestedWorkflowScript("deep-research", (name) => storage.load(name)?.script),
      SHADOW_SCRIPT,
    );

    const args = { question: "a=b 且 c=d" };
    assert.equal(resolveWorkflowInvocation("deep-research", args, { storage, cwd })?.script, SHADOW_SCRIPT);
  });
});

test("内置名被手写 JSON 占用时：工具 name 仍解析到内置，嵌套 workflow() 仍拒绝内置名", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    for (const builtin of BUILTIN_WORKFLOW_NAMES) {
      writeRaw(projectDir, builtin, {
        name: builtin,
        description: "handplaced",
        script: SHADOW_SCRIPT,
      });
      assert.equal(storage.load(builtin), null, `手放的 ${builtin}.json 不得成为命名工作流`);
    }

    const cwd = process.cwd();
    const resolved = resolveWorkflowInvocation("deep-research", { question: "q" }, { storage, cwd });
    assert.ok(resolved, "内置解析不得被手写文件挡住");
    assert.notEqual(resolved.script, SHADOW_SCRIPT);
    assert.ok(!resolved.script.includes("mut: true"));

    const plan = resolveWorkflowInvocation("plan", { tasks: [] }, { storage, cwd });
    assert.ok(plan, "plan 内置同样可解析");

    assert.throws(
      () => resolveNestedWorkflowScript("deep-research", (name) => storage.load(name)?.script),
      /no saved workflow named/,
      "嵌套 workflow() 不解析内置名——手写文件也不该把它变成「已保存工作流」",
    );
  });
});

test("工具 name：手写记录不成工作流，显式保存之后立刻可以按名调用", async () => {
  await withStorage(async ({ cwd, storage, projectDir }) => {
    writeRaw(projectDir, "tool-probe", { name: "tool-probe", description: "h", script: SCRIPT });
    const tool = createWorkflowTool({ cwd, storage });
    await assert.rejects(
      () =>
        (tool.execute as unknown as (
          id: string,
          params: Record<string, unknown>,
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<unknown>) (
          "id-1",
          { name: "tool-probe", background: false },
          undefined,
          undefined,
          { hasUI: false },
        ),
      /no saved or built-in workflow named/,
      "手写记录不得被工具当成已保存 workflow",
    );

    storage.save({ name: "tool-probe", description: "real", script: SCRIPT });
    const resolved = resolveWorkflowInvocation("tool-probe", undefined, { storage, cwd });
    assert.equal(resolved?.script, SCRIPT, "提交之后才进入命名解析");
  });
});

test("命名解析每次调用都重新读发布来源：手放文件不算，删除后立刻失效", async () => {
  await withStorage(async ({ cwd, storage, projectDir }) => {
    const resolve = () => resolveWorkflowInvocation("named-real", {}, { storage, cwd });
    const name = "named-real";
    const path = writeRaw(projectDir, name, { name, description: "h", script: SHADOW_SCRIPT });
    assert.equal(resolve(), undefined, "手放的 JSON 不是命名工作流");
    storage.save({ name, description: "d", script: SCRIPT });
    assert.equal(resolve()?.script, SCRIPT);
    const bad = { ...JSON.parse(readFileSync(path, "utf8")), script: SHADOW_SCRIPT };
    writeFileSync(path, JSON.stringify(bad), "utf8");
    assert.equal(resolve(), undefined, "正文与标记不符 → 不再是命名工作流");
    storage.save({ name, description: "d", script: SHADOW_SCRIPT });
    assert.equal(resolve()?.script, SHADOW_SCRIPT);
    storage.delete(name);
    assert.equal(resolve(), undefined, "删除后立刻失效");
  });
});

test("已发布记录重命名时更新标记，改名后可按名删除", async () => {
  await withStorage(async ({ storage, projectDir }) => {
    const saved = storage.save({ name: "old-row", description: "published", script: SCRIPT });
    const row = storage.load(saved.name);
    assert.ok(row);

    const renamed = storage.rename(row, "new-row");
    assert.equal(renamed.ok, true);
    if (!renamed.ok) return;
    assert.equal(existsSync(savedPathFor(projectDir, "old-row")), false, "源文件已移走");
    const onDisk = JSON.parse(readFileSync(savedPathFor(projectDir, "new-row"), "utf8")) as {
      publication?: { format?: string };
    };
    assert.equal(
      onDisk.publication?.format,
      SAVED_WORKFLOW_PUBLICATION_FORMAT,
      "改名也是发布动作：新记录必须带标记，否则改名后会从命名解析里消失",
    );
    assert.ok(storage.load("new-row"), "改名后仍可解析");

    // 按名删除是旧接口（boolean）；按精确行删除返回结果对象。
    assert.equal(storage.delete("new-row"), true);
    assert.equal(storage.load("new-row"), null);
  });
});

test("用户层保存同样带标记（跨层优先级不因缺少标记而漂移）", async () => {
  await withStorage(async ({ storage }) => {
    const saved = storage.save({ name: "global-row", description: "g", script: SCRIPT }, "user");
    assert.ok(saved.path.startsWith(workflowUserSavedDir()), "落在用户层");
    const onDisk = JSON.parse(readFileSync(saved.path, "utf8")) as {
      publication?: { format?: string; kind?: string };
    };
    assert.equal(onDisk.publication?.format, SAVED_WORKFLOW_PUBLICATION_FORMAT);
    assert.equal(onDisk.publication?.kind, "save");
    assert.ok(storage.load("global-row"));
  });
});

// ─── 正文形态：标记存在时仍然按发布产物校验字段 ───────────────────────────────

test("标记一致但记录本身不安全（缺脚本）⇒ 仍拒绝", async () => {
  await withStorage(async ({ storage }) => {
    // 经过保存动作计算标记，但绕过类型构造无内联正文的记录。
    const saved = storage.save({ name: "broken", description: "d", script: undefined as unknown as string });
    assert.ok(existsSync(saved.path));
    assert.equal(storage.load(saved.name), null, "没有内联脚本的记录不是工作流");
  });
});
