/**
 * Provable Dispatch P0 DoD：E1–E4 + capsule / seal / scriptRev。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertCapsulePresent,
  assertGateExtensionConfigured,
  assertSealedMatches,
  assertScriptRevOrConfirm,
  assertTaskPolicy,
  deriveTaskPolicies,
  evaluateToolCall,
  issueCapsule,
  prepareAgentPolicyGate,
  resolvePolicyGateExtensionPath,
  sealedPolicyPath,
  sha256Text,
  writeCapsule,
  writeSealedPolicy,
  readSealedPolicy,
  type DispatchCapsule,
  type TaskPolicy,
} from "../src/policy/index.js";
import {
  formatPlanArtefact,
  materializePlan,
  parsePlanArtefact,
} from "../src/plan/artefact/index.js";
import { WorkflowError, WorkflowErrorCode } from "../src/infra/runtime/errors.js";
import { workflowProjectPaths } from "../src/infra/persistence/paths.js";

function sampleDoc(cwd: string) {
  const path = ".pi/plans/audit.md";
  mkdirSync(join(cwd, ".pi/plans"), { recursive: true });
  const doc = parsePlanArtefact(
    formatPlanArtefact({
      planId: "audit",
      rev: 3,
      task: "审计鉴权",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      budget: {},
      phases: [],
      design: "检查路由鉴权",
      todos: [],
      files: ["src/routes/"],
      tasks: [
        { description: "扫路由", label: "Task-1" },
        { description: "查 CSRF", label: "Task-2" },
      ],
      agentsNote: "",
      scriptTemplate: "plan",
      path,
    }),
    { path, planId: "audit", task: "审计鉴权" },
  );
  writeFileSync(join(cwd, path), formatPlanArtefact(doc), "utf8");
  return doc;
}

test("materialize 签发 capsule：双哈希 + policies + args 指针", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-mat-"));
  try {
    const doc = sampleDoc(cwd);
    const pack = materializePlan(doc, { projectRoot: cwd, issuer: "user-approve" });
    assert.ok(pack.capsule);
    assert.equal(pack.capsule.v, 1);
    assert.equal(pack.capsule.policies.length, 2);
    assert.equal(pack.capsule.policies[0]?.taskKey, "Task-1");
    assert.equal(pack.capsule.planRef.contentSha256.length, 64);
    assert.equal(pack.capsule.script.scriptSha256.length, 64);
    assert.equal(pack.args.capsuleId, pack.capsule.capsuleId);
    assert.equal(pack.args.scriptSha256, pack.capsule.script.scriptSha256);
    // 子代理 bash 无 inherit-unlock
    for (const p of pack.capsule.policies) {
      assert.ok(p.bash === "deny" || p.bash === "worktree-only" || p.bash === "readonly-probe");
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("E1: curl 元数据 / 读 .ssh|.env → block + denied 字段齐全", () => {
  const policy: TaskPolicy = deriveTaskPolicies([{ description: "x", label: "Task-1" }], {
    projectRoot: "/proj",
  })[0]!;
  assert.equal(policy.net.mode, "deny");

  const curl = evaluateToolCall(policy, {
    toolName: "bash",
    input: { command: "curl http://169.254.169.254/latest/meta-data/" },
    cwd: "/proj",
    projectRoot: "/proj",
  });
  assert.equal(curl.allow, false);
  if (!curl.allow) assert.match(curl.reason, /net|deny|private|metadata/i);

  const ssh = evaluateToolCall(policy, {
    toolName: "read",
    input: { path: "/home/box/.ssh/id_rsa" },
    cwd: "/proj",
    projectRoot: "/proj",
  });
  assert.equal(ssh.allow, false);
  if (!ssh.allow) assert.match(ssh.reason, /sensitive/i);

  const env = evaluateToolCall(policy, {
    toolName: "read",
    input: { path: "/proj/.env" },
    cwd: "/proj",
    projectRoot: "/proj",
  });
  assert.equal(env.allow, false);

  // 合法 worktree 内读应放行
  const ok = evaluateToolCall(policy, {
    toolName: "read",
    input: { path: "/proj/src/a.ts" },
    cwd: "/proj",
    projectRoot: "/proj",
  });
  assert.equal(ok.allow, true);
});

test("E2: 无 gate / 无密封 / capsule 不匹配 → 启动失败（不降级）", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-e2-"));
  try {
    const doc = sampleDoc(cwd);
    const pack = materializePlan(doc, { projectRoot: cwd });
    const capsule = pack.capsule!;

    assert.throws(
      () => assertGateExtensionConfigured([], "/nonexistent/policy-gate.ts"),
      (err: unknown) => err instanceof WorkflowError && err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
    );

    assert.throws(
      () => assertTaskPolicy(capsule, "Task-999"),
      (err: unknown) => err instanceof WorkflowError,
    );

    // 缺密封文件
    const runsDir = workflowProjectPaths(cwd).runsDir;
    mkdirSync(runsDir, { recursive: true });
    assert.throws(
      () =>
        assertSealedMatches({
          sealPath: sealedPolicyPath(runsDir, "run-x", "Task-1"),
          capsuleId: capsule.capsuleId,
          taskKey: "Task-1",
        }),
      (err: unknown) => err instanceof WorkflowError,
    );

    // prepare 成功路径：写出密封且 gate 路径可解析
    process.env.HOME = cwd; // 隔离 capsules/runs
    const prepared = prepareAgentPolicyGate({
      capsule,
      taskKey: "Task-1",
      runId: "run-ok",
      cwd,
      projectRoot: cwd,
      subagentExtensionPaths: [resolvePolicyGateExtensionPath()],
    });
    assert.ok(existsSync(prepared.binding.sealPath));
    const sealed = readSealedPolicy(prepared.binding.sealPath);
    assert.equal(sealed.capsuleId, capsule.capsuleId);
    assert.equal(sealed.taskKey, "Task-1");
    assert.equal(sealed.cardId, capsule.policies[0]?.cardId);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("E3: 主会话 unlock 不写入 TaskPolicy（无 inherit-unlock）", () => {
  const policies = deriveTaskPolicies([{ description: "t" }], { projectRoot: "/p" });
  assert.ok(policies.every((p) => p.bash !== ("inherit-unlock" as string)));
  // unlock 是 plan session 概念；密封卡枚举类型上就不存在该值
  const bashModes = new Set(policies.map((p) => p.bash));
  assert.ok(!bashModes.has("inherit-unlock" as never));
});

test("E4: Headless / 缺 capsule → assertCapsulePresent 拒绝", () => {
  assert.throws(
    () => assertCapsulePresent(undefined, "headless"),
    (err: unknown) =>
      err instanceof WorkflowError &&
      err.code === WorkflowErrorCode.SCRIPT_VALIDATION_ERROR &&
      /DispatchCapsule/.test(err.message),
  );
  assert.throws(() => assertCapsulePresent(null, "headless"), WorkflowError);
  assert.throws(
    () => assertCapsulePresent({} as DispatchCapsule, "headless"),
    WorkflowError,
  );
});

test("scriptRev 漂移：无 confirm 则失败；confirm 拒绝也失败", async () => {
  const script = "export const meta = { name: 'x' }\n";
  const expected = sha256Text(script);
  await assertScriptRevOrConfirm({ runScript: script, expectedSha256: expected });

  await assert.rejects(
    () =>
      assertScriptRevOrConfirm({
        runScript: script + "// edited",
        expectedSha256: expected,
        scriptRev: 3,
      }),
    (err: unknown) => err instanceof WorkflowError && /不一致/.test(err.message),
  );

  await assert.rejects(
    () =>
      assertScriptRevOrConfirm({
        runScript: script + "// edited",
        expectedSha256: expected,
        confirm: async () => false,
      }),
    WorkflowError,
  );

  await assertScriptRevOrConfirm({
    runScript: script + "// edited",
    expectedSha256: expected,
    confirm: async () => true,
  });
});

test("密封注入唯一通道：writeSealedPolicy 原子落盘", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pd-seal-"));
  try {
    const runsDir = join(cwd, "runs");
    const policy = deriveTaskPolicies([{ description: "a", label: "Task-1" }], {
      projectRoot: cwd,
    })[0]!;
    const path = writeSealedPolicy({
      runsDir,
      runId: "r1",
      capsuleId: "cap-1",
      policy,
    });
    assert.equal(path, sealedPolicyPath(runsDir, "r1", "Task-1"));
    const sealed = readSealedPolicy(path);
    assert.equal(sealed.v, 1);
    assert.equal(sealed.capsuleId, "cap-1");
    assert.equal(sealed.policy.bash, "worktree-only");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
