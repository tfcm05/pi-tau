/** `/workflows run <planId[@rev]>`：只重跑已批准的 plan 脚本，其余 fail-closed。 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerWorkflowCommands } from "../src/commands/slash/workflows.js";
import {
  loadPlanArtefact,
  materializePlan,
  parseRunRef,
  resolveApprovedPlan,
  syncArtefactFromDispatchPlan,
  workflowScriptRelativePath,
  type PlanArtefact,
} from "../src/plan/artefact/index.js";
import { startPlanDispatch, type StartPlanDispatchOptions } from "../src/plan/session/dispatch.js";
import type { PlanSessionState } from "../src/plan/session/persist.js";
import type { DispatchPlan } from "../src/plan/parse/parse.js";
import { setTodoDone, loadTodos } from "../src/plan/todos/index.js";
import { capsulesDir, writeCapsule } from "../src/sealed-tool-policy/index.js";
import { workflowHomeDir, workflowProjectPaths } from "../src/infra/persistence/paths.js";
import { makeCommandRegistryPi } from "./helpers/mock-pi.js";
import { withFakeHomeAsync } from "./helpers/fake-home.js";

function plan(...descriptions: string[]): DispatchPlan {
  return {
    task: "演示",
    tasks: descriptions.map((description, i) => ({ description, label: `T${i + 1}` })),
    script: "plan",
    agentsNote: "",
    design: "d",
  };
}

const FAKE_SHA = "0".repeat(64);

interface Env {
  cwd: string;
  starts: Array<{ script: string; args: Record<string, unknown> }>;
  run(args: string): Promise<string[]>;
  dispatch(
    doc: PlanArtefact,
    options?: StartPlanDispatchOptions,
  ): Promise<{ runId: string | undefined; notes: string[] }>;
  approve(doc: PlanArtefact, issuer?: "user-approve" | "cascade" | "yolo-auto" | "headless-auto" | "auto-dispatch"): Promise<void>;
}

async function withEnv(fn: (env: Env) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "wf-run-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "wf-run-cwd-"));
  try {
    await withFakeHomeAsync(home, async () => {
      const starts: Env["starts"] = [];
      const manager = {
        listRuns: () => [],
        getRun: () => undefined,
        on() {
          return manager;
        },
        off() {
          return manager;
        },
        startInBackground: mock.fn((script: string, args: Record<string, unknown>) => {
          starts.push({ script, args });
          return { runId: `run-${starts.length}` };
        }),
      };
      const storage = { save: (_entry: { name: string; description: string; script: string }) => ({}) };
      const h = makeCommandRegistryPi();
      registerWorkflowCommands(h.pi, manager as never, { cwd, storage: storage as never });
      const handler = h.commands[0]!.handler;
      const notified: string[] = [];
      const ctx = {
        ui: { notify: (m: string) => notified.push(m), setStatus: () => {} },
        mode: "rpc",
        hasUI: false,
      } as unknown as ExtensionCommandContext;
      const deps = {
        getManager: () => manager as never,
        getCwd: () => cwd,
        getStorage: () => storage as never,
        persistSession() {},
      };
      async function dispatch(
        doc: PlanArtefact,
        options: StartPlanDispatchOptions = { issuer: "user-approve", headless: false },
      ) {
        const notes: string[] = [];
        const session: PlanSessionState = {
          task: doc.task,
          cascade: false,
          round: 0,
          allowPermission: false,
          clarified: true,
        };
        const runId = await startPlanDispatch(
          deps,
          { ui: { notify: (m: string) => notes.push(m) } } as unknown as Pick<ExtensionContext, "ui">,
          session,
          doc,
          options,
        );
        return { runId, notes };
      }
      await fn({
        cwd,
        starts,
        async run(args) {
          notified.length = 0;
          await handler(args, ctx);
          return [...notified];
        },
        dispatch,
        async approve(doc, issuer = "user-approve") {
          // 旧 issuer 只种盘（读兼容夹具），不经 startPlanDispatch 写面。
          if (issuer === "yolo-auto" || issuer === "cascade") {
            const pack = materializePlan(doc, { projectRoot: cwd, issuer: "user-approve" });
            assert.ok(pack.capsule, "materialize must yield capsule");
            pack.capsule.issuer = issuer;
            writeCapsule(capsulesDir(cwd), pack.capsule);
            storage.save({
              name: pack.savedName,
              description: pack.description,
              script: pack.script,
            });
            starts.length = 0;
            return;
          }
          const { runId } = await dispatch(doc, { issuer, headless: false });
          assert.ok(runId, "approve dispatch must start");
          starts.length = 0;
        },
      });
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

function pinOf(cwd: string, planId: string): { contentSha256: string; scriptSha256: string } {
  const approved = resolveApprovedPlan(cwd, { planId }, capsulesDir(cwd));
  if (!approved.ok) throw new Error(approved.reason);
  return {
    contentSha256: approved.capsule.planRef.contentSha256,
    scriptSha256: approved.capsule.script.scriptSha256,
  };
}

test("run_approved_plan_starts_exactly_once_and_leaves_files_untouched", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    const planBefore = readFileSync(join(env.cwd, doc.path), "utf8");
    const scriptBefore = readFileSync(join(env.cwd, workflowScriptRelativePath(doc.planId)), "utf8");

    const out = await env.run(`run ${doc.planId}@${doc.rev}`);
    assert.equal(env.starts.length, 1);
    assert.deepEqual((env.starts[0]!.args.planRef as { planId: string; rev: number }).rev, doc.rev);
    assert.equal(env.starts[0]!.script, scriptBefore);
    const text = out.join("\n");
    assert.ok(text.startsWith(`重跑已批准 ${doc.planId}@${doc.rev} → `), text);
    assert.match(text, /运行 run-1。$/);
    assert.doesNotMatch(text, /^已批准|第 \d+ 轮/);
    assert.equal(readFileSync(join(env.cwd, doc.path), "utf8"), planBefore);
    assert.equal(readFileSync(join(env.cwd, workflowScriptRelativePath(doc.planId)), "utf8"), scriptBefore);
  });
});

test("run_unapproved_plan_is_rejected_without_start", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.equal(env.starts.length, 0);
    assert.match(out, /没有批准记录/);
    assert.match(out, /\/plan approve/);
  });
});

test("run_accepts_auto_cascade_issuers", async () => {
  for (const issuer of ["auto-dispatch", "yolo-auto", "cascade"] as const) {
    await withEnv(async (env) => {
      const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
      await env.approve(doc, issuer);
      await env.run(`run ${doc.planId}`);
      assert.equal(env.starts.length, 1, issuer);
    });
  }
});

test("run_headless_auto_capsule_is_not_an_approval", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc, "headless-auto");
    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.equal(env.starts.length, 0);
    assert.match(out, /没有批准记录/);
  });
});

test("run_omitted_rev_prefers_user_approve_over_newer_headless_auto", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc, "user-approve");
    await env.approve(loadPlanArtefact(env.cwd, doc.planId)!, "headless-auto");
    await env.run(`run ${doc.planId}`);
    assert.equal(env.starts.length, 1);
  });
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc, "headless-auto");
    await env.approve(loadPlanArtefact(env.cwd, doc.planId)!, "user-approve");
    await env.run(`run ${doc.planId}`);
    assert.equal(env.starts.length, 1);
  });
});

test("run_rev_mismatch_is_rejected", async () => {
  await withEnv(async (env) => {
    const v1 = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(v1);

    // 指定的 rev 不是磁盘版
    let out = (await env.run(`run ${v1.planId}@9`)).join("\n");
    assert.match(out, /不是 @9/);

    // 磁盘已升到 @2 但未批准
    const v2 = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a", "b"), v1);
    assert.equal(v2.rev, 2);
    out = (await env.run(`run ${v2.planId}`)).join("\n");
    assert.match(out, /最近批准的是 .*@1，磁盘上已是 @2/);
    out = (await env.run(`run ${v2.planId}@1`)).join("\n");
    assert.match(out, /磁盘上是 .*@2，不是 @1/);
    out = (await env.run(`run ${v2.planId}@2`)).join("\n");
    assert.match(out, /@2 没有批准记录/);
    assert.equal(env.starts.length, 0);
  });
});

test("run_missing_plan_is_rejected", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    rmSync(join(env.cwd, doc.path));
    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.equal(env.starts.length, 0);
    assert.match(out, /找不到计划/);
    const none = (await env.run("run nope-123")).join("\n");
    assert.match(none, /找不到计划/);
  });
});

test("run_omitted_rev_uses_latest_approved", async () => {
  await withEnv(async (env) => {
    const v1 = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(v1);
    const v2 = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a", "b"), v1);
    await env.approve(v2);

    await env.run(`run ${v2.planId}`);
    assert.equal(env.starts.length, 1);
    assert.equal((env.starts[0]!.args.planRef as { rev: number }).rev, 2);
  });
});

test("run_rejects_plan_or_script_changed_after_approval_but_allows_todo_ticks", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);

    // 勾选待办不影响批准
    setTodoDone(env.cwd, doc.planId, loadTodos(env.cwd, doc.planId).items[0]!.id, true);
    await env.run(`run ${doc.planId}`);
    assert.equal(env.starts.length, 1);
    await env.approve(loadPlanArtefact(env.cwd, doc.planId)!);

    // plan.md 契约字节被改但 rev 未变
    appendFileSync(join(env.cwd, doc.path), "\n补充一行\n");
    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.match(out, /在批准后被改动/);
    assert.equal(env.starts.length, 0);
  });

  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    const scriptPath = join(env.cwd, workflowScriptRelativePath(doc.planId));
    writeFileSync(scriptPath, `${readFileSync(scriptPath, "utf8")}// tweak\n`);
    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.match(out, /workflow\.js 在批准后被改动/);
    assert.equal(env.starts.length, 0);
  });
});

test("run_skips_corrupt_capsules_and_keeps_valid_approval", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    const dir = capsulesDir(env.cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${randomUUID()}.json`), "{not-json");
    const hollowId = randomUUID();
    writeFileSync(join(dir, `${hollowId}.json`), JSON.stringify({ v: 1, capsuleId: hollowId, policies: [] }));

    const none = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.equal(env.starts.length, 0);
    assert.match(none, /没有批准记录/);

    await env.approve(doc);
    writeFileSync(join(dir, `${randomUUID()}.json`), "{still-bad");
    await env.run(`run ${doc.planId}`);
    assert.equal(env.starts.length, 1);
  });
});

test("run_usage_for_missing_or_malformed_args", async () => {
  await withEnv(async (env) => {
    for (const args of ["run", "run ../x", "run a.md", "run a@0", "run a@x", "run a b"]) {
      const out = (await env.run(args)).join("\n");
      assert.match(out, /用法：\/workflows run <planId\[@rev\]>/, args);
    }
    assert.equal(env.starts.length, 0);
    assert.deepEqual(parseRunRef("demo-1@3"), { planId: "demo-1", rev: 3 });
    assert.deepEqual(parseRunRef("demo-1"), { planId: "demo-1" });
  });
});

test("rerun_pin_is_required_and_must_match_rematerialize", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    const pin = pinOf(env.cwd, doc.planId);

    let result = await env.dispatch(doc, { issuer: "user-approve", notice: "rerun", headless: false });
    assert.equal(result.runId, undefined);
    assert.equal(env.starts.length, 0);
    assert.match(result.notes.join("\n"), /必须钉上批准时的计划\/脚本哈希/);

    result = await env.dispatch(doc, {
      issuer: "user-approve",
      notice: "rerun",
      headless: false,
      pin: { ...pin, contentSha256: FAKE_SHA },
    });
    assert.equal(result.runId, undefined);
    assert.equal(env.starts.length, 0);
    assert.match(result.notes.join("\n"), /计划内容与批准记录不一致/);

    result = await env.dispatch(doc, {
      issuer: "user-approve",
      notice: "rerun",
      headless: false,
      pin: { ...pin, scriptSha256: FAKE_SHA },
    });
    assert.equal(result.runId, undefined);
    assert.equal(env.starts.length, 0);
    assert.match(result.notes.join("\n"), /workflow\.js 与批准记录不一致/);

    appendFileSync(join(env.cwd, doc.path), "\n补充一行\n");
    result = await env.dispatch(doc, { issuer: "user-approve", notice: "rerun", headless: false, pin });
    assert.equal(result.runId, undefined);
    assert.equal(env.starts.length, 0);
    assert.match(result.notes.join("\n"), /计划内容与批准记录不一致/);
  });

  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    const pin = pinOf(env.cwd, doc.planId);
    const scriptPath = join(env.cwd, workflowScriptRelativePath(doc.planId));
    writeFileSync(scriptPath, `${readFileSync(scriptPath, "utf8")}// tweak\n`);
    const result = await env.dispatch(doc, { issuer: "user-approve", notice: "rerun", headless: false, pin });
    assert.equal(result.runId, undefined);
    assert.equal(env.starts.length, 0);
    assert.match(result.notes.join("\n"), /workflow\.js 与批准记录不一致/);
  });
});

test("approve_dispatch_notice_keeps_approval_wording", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    const { notes } = await env.dispatch(doc, { issuer: "user-approve", headless: false });
    assert.equal(notes.length, 1);
    assert.ok(notes[0]!.startsWith(`已批准 ${doc.planId}@${doc.rev} → `), notes[0]);
    assert.match(notes[0]!, /运行 run-1（第 1 轮）。$/);
    assert.doesNotMatch(notes[0]!, /重跑/);
  });
});

test("run_does_not_see_approval_from_another_cwd", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    assert.equal(capsulesDir(env.cwd), join(workflowProjectPaths(env.cwd).rootDir, "capsules"));

    const other = mkdtempSync(join(tmpdir(), "wf-run-other-"));
    try {
      const otherDoc = syncArtefactFromDispatchPlan(other, "演示", plan("a"), null);
      assert.equal(otherDoc.planId, doc.planId);
      assert.notEqual(capsulesDir(other), capsulesDir(env.cwd));
      const looked = resolveApprovedPlan(other, { planId: otherDoc.planId }, capsulesDir(other));
      assert.equal(looked.ok, false);
      if (!looked.ok) assert.match(looked.reason, /没有批准记录/);
      const self = resolveApprovedPlan(env.cwd, { planId: doc.planId }, capsulesDir(env.cwd));
      assert.equal(self.ok, true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

test("run_ignores_legacy_global_capsules_dir", async () => {
  await withEnv(async (env) => {
    const doc = syncArtefactFromDispatchPlan(env.cwd, "演示", plan("a"), null);
    await env.approve(doc);
    const projectDir = capsulesDir(env.cwd);
    const names = readdirSync(projectDir).filter((name) => name.endsWith(".json"));
    assert.ok(names.length > 0);
    const globalDir = join(workflowHomeDir(), "capsules");
    mkdirSync(globalDir, { recursive: true });
    for (const name of names) {
      copyFileSync(join(projectDir, name), join(globalDir, name));
    }
    rmSync(projectDir, { recursive: true, force: true });

    const out = (await env.run(`run ${doc.planId}`)).join("\n");
    assert.match(out, /没有批准记录/);
    assert.equal(env.starts.length, 0);
  });
});
