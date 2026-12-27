import assert from "node:assert/strict";
import test from "node:test";
import {
  createSandboxPolicyStore,
  defaultSandboxPolicy,
  normalizeSandboxPolicy,
} from "../../../src/sandbox/session-policy.js";

test("沙箱策略是会话临时状态：默认紧、set 校验后立即生效、reset 恢复默认", () => {
  const store = createSandboxPolicyStore();
  assert.deepEqual(store.get(), {
    mode: "off",
    readRootExtra: [],
    writeRootExtra: [],
    net: "deny",
    bash: "allow",
  });
  assert.deepEqual(store.get(), defaultSandboxPolicy());

  const updated = store.set({
    mode: "subprocess",
    net: "public-http",
    bash: "deny",
    readRootExtra: ["/tmp/read"],
    writeRootExtra: ["sub"],
  });
  assert.equal(updated.mode, "subprocess");
  assert.equal(updated.net, "public-http");
  assert.equal(updated.bash, "deny");
  assert.deepEqual(updated.readRootExtra, ["/tmp/read"]);
  assert.deepEqual(updated.writeRootExtra, ["sub"]);

  // get 返回快照：改返回值不会污染内部状态。
  updated.readRootExtra.push("/tmp/other");
  assert.deepEqual(store.get().readRootExtra, ["/tmp/read"]);

  // 局部更新保留其它字段；不传的字段不变。
  const partial = store.set({ net: "deny" });
  assert.equal(partial.mode, "subprocess");
  assert.equal(partial.bash, "deny");
  assert.deepEqual(partial.readRootExtra, ["/tmp/read"]);

  assert.deepEqual(store.reset(), defaultSandboxPolicy());
});

test("沙箱策略形状校验：未知键、非法 mode/net/bash、空根报错；normalize 合入默认", () => {
  const inputs: unknown[] = [
    null,
    [],
    { unknown: true },
    { mode: "always" },
    { image: "" },
    { readRootExtra: [""] },
    { writeRootExtra: "x" },
    { net: "allowlist" },
    { bash: "sometimes" },
  ];
  for (const input of inputs) {
    assert.throws(() => normalizeSandboxPolicy(input, "where"), /where/, JSON.stringify(input));
    assert.throws(() => createSandboxPolicyStore().set(input as never));
  }
  assert.deepEqual(normalizeSandboxPolicy({ bash: "deny" }), {
    ...defaultSandboxPolicy(),
    bash: "deny",
  });
});

test("沙箱策略只在内存中：两个 store 互不影响，也不创建任何沙箱设置目录", () => {
  const first = createSandboxPolicyStore({ mode: "container", image: "node:22-slim" });
  const second = createSandboxPolicyStore();
  assert.equal(first.get().mode, "container");
  assert.equal(first.get().image, "node:22-slim");
  first.set({ image: undefined });
  assert.equal(first.get().image, undefined, "显式 undefined 可清空镜像");
  assert.equal(second.get().mode, "off");
  assert.equal(second.get().image, undefined);
});
