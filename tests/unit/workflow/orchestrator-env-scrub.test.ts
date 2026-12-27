/**
 * 编排子进程的环境契约。
 *
 * subprocess 模式下子进程拿到的是**白名单**，不是父进程环境的拷贝：只有
 * PATH/HOME/TMPDIR/LANG/LC_ALL/TERM 与两个 NODE_* 会被带过去，其余一律不拷贝。
 * 这与 worker 模式不同 —— worker_threads 与宿主共享 process.env（`script-worker.ts`
 * 头注释已声明这一点），那条路靠的是「vm 逃逸即失去隔离」的既有取舍，不是清洗。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { buildOrchestratorChildEnv } from "../../../src/workflow/script/process-sandbox.js";

/** 按给定的父环境构造子进程环境；不改动真实 process.env。 */
function childEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildOrchestratorChildEnv(parent);
}

test("固定白名单原样带过去", () => {
  const env = childEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/home/u",
    TMPDIR: "/tmp/u",
    LANG: "zh_CN.UTF-8",
    LC_ALL: "zh_CN.UTF-8",
    TERM: "xterm-256color",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin:/bin",
    HOME: "/home/u",
    TMPDIR: "/tmp/u",
    LANG: "zh_CN.UTF-8",
    LC_ALL: "zh_CN.UTF-8",
    TERM: "xterm-256color",
  });
});

test("白名单缺席时给兜底值，不把 undefined 传下去", () => {
  const env = childEnv({});
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(typeof env.HOME, "string");
  assert.equal(typeof env.TMPDIR, "string");
  assert.equal(env.LANG, undefined);
});

test("任意宿主变量都不拷贝：密钥、控制变量、普通变量一视同仁", () => {
  const env = childEnv({
    OPENAI_API_KEY: "sk-1",
    GITHUB_TOKEN: "ghp-2",
    MY_PROVIDER: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
    FOO: "bar",
    DW_ORCHESTRATOR_SANDBOX: "container",
    PI_WORKFLOW_RUN_ID: "run-1",
    NODE_OPTIONS: "--require=./hook.cjs",
  });
  for (const key of [
    "OPENAI_API_KEY",
    "GITHUB_TOKEN",
    "MY_PROVIDER",
    "FOO",
    "DW_ORCHESTRATOR_SANDBOX",
    "PI_WORKFLOW_RUN_ID",
    "NODE_OPTIONS",
  ]) {
    assert.equal(env[key], undefined, `${key} 不该进入编排子进程`);
  }
});

test("两个 NODE_* 是显式例外", () => {
  const env = childEnv({
    NODE_PATH: "/opt/node_modules",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
  });
  assert.equal(env.NODE_PATH, "/opt/node_modules");
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/etc/ssl/extra.pem");
});
