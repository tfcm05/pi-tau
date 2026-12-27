import assert from "node:assert/strict";
import test from "node:test";
import { createWorkflowStorage } from "../../../src/workflow/infra/persistence/saved.js";
import { withIsolatedHome } from "../../helpers/fake-home.js";

const SCRIPT = `export const meta = { name: 'demo', description: 'd' }
await agent('x')
return { ok: true }`;

const save = (name: string, description = "d") =>
  ({ name, description, script: SCRIPT, parameters: [] }) as never;

/**
 * 已保存 workflow 的全生命周期。覆盖的是「多个操作连起来才对」的部分：
 * 同名覆盖、改名撞名、删除后重名重建 —— 单看每个函数都正常，串起来才是用户走的路。
 */
test(
  "saved workflows: 覆盖、改名、删除、重建",
  withIsolatedHome(async (cwd) => {
    const store = createWorkflowStorage(cwd);
    const names = () =>
      store
        .list()
        .map((w) => w.name)
        .sort();

    store.save(save("alpha", "a"));
    store.save(save("beta", "b"));
    assert.deepEqual(names(), ["alpha", "beta"]);

    // 同名再存是覆盖，不是新增。
    store.save(save("alpha", "a2"));
    assert.deepEqual(names(), ["alpha", "beta"]);
    assert.equal(
      store.list().find((w) => w.name === "alpha")?.description,
      "a2",
    );

    // 改名撞名必须拒绝，且报错串要能读：斜杠前缀只在命令位置出现。
    const beta = store.list().find((w) => w.name === "beta");
    assert.ok(beta);
    const conflict = store.rename(beta, "alpha");
    assert.equal(conflict.ok, false);
    if (conflict.ok) throw new Error("unreachable");
    assert.equal(conflict.code, "conflict");
    assert.equal(conflict.message, "/alpha 已被占用：已存在同名的已保存 workflow。");
    assert.doesNotMatch(conflict.message, /名为 \//);
    assert.deepEqual(names(), ["alpha", "beta"]);

    // 改名成功。
    assert.equal(store.rename(beta, "gamma").ok, true);
    assert.deepEqual(names(), ["alpha", "gamma"]);

    // 删除不存在的不算错误，返回 false。
    assert.equal(store.delete("nope"), false);

    // 删除后同名的可以重建。
    store.delete("gamma");
    store.save(save("gamma", "again"));
    assert.deepEqual(names(), ["alpha", "gamma"]);
    assert.equal(
      store.list().find((w) => w.name === "gamma")?.description,
      "again",
    );
  }),
);

test(
  "saved workflows: 非法名一律拒绝",
  withIsolatedHome(async (cwd) => {
    const store = createWorkflowStorage(cwd);
    for (const bad of ["", "  ", "a/b", "../x", "x\u0000y"]) {
      assert.throws(
        () => store.save(save(bad)),
        /名称必须是非空/,
        `应拒绝 ${JSON.stringify(bad)}`,
      );
    }
    assert.deepEqual(store.list(), []);
  }),
);
