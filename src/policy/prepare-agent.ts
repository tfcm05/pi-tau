/**
 * agent() 启动前：写密封 → 断言 gate → 返回 binding（fail-closed）。
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import {
  assertGateExtensionConfigured,
  assertPolicyGateHandlersRegistered,
  assertSealedMatches,
  assertTaskPolicy,
} from "./assert.js";
import type { DispatchCapsule } from "./types.js";
import { writeSealedPolicy } from "./seal.js";
import { ensurePolicyGateOnPaths, resolvePolicyGateExtensionPath } from "./paths.js";
import type { PolicySealBinding } from "./bind.js";
import { workflowProjectPaths } from "../infra/persistence/paths.js";
import { sha256Json, sha256Text } from "./hash.js";

export function prepareAgentPolicyGate(options: {
  capsule: DispatchCapsule;
  taskKey: string;
  runId: string;
  cwd: string;
  projectRoot: string;
  /** 将进入 loader 的路径；必须已含（或经 ensure 后含）真 gate。 */
  subagentExtensionPaths?: string[];
  /** 若提供，则必须与 extensionPaths 一样含真 gate（防 prepared 列表与 loader 脱节）。 */
  loaderExtensionPaths?: string[];
}): { binding: PolicySealBinding; extensionPaths: string[] } {
  const policy = assertTaskPolicy(options.capsule, options.taskKey);
  const policySha256 = sha256Json(policy);

  // 运行期复核计划内容哈希（可证明路径）
  const planPath = options.capsule.planRef.path;
  if (planPath) {
    const abs = join(options.projectRoot, planPath);
    if (!existsSync(abs)) {
      throw new WorkflowError(
        `provable dispatch: plan file missing for contentSha256 check (${planPath})`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    const content = readFileSync(abs, "utf8");
    if (sha256Text(content) !== options.capsule.planRef.contentSha256) {
      throw new WorkflowError(
        `provable dispatch: plan contentSha256 drift (fail-closed)`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
  }

  const extensionPaths = ensurePolicyGateOnPaths(options.subagentExtensionPaths);
  const gatePath = resolvePolicyGateExtensionPath();
  assertGateExtensionConfigured(extensionPaths, gatePath);
  // loader 实际使用的列表必须也能通过同一断言
  const loaderPaths = options.loaderExtensionPaths ?? options.subagentExtensionPaths;
  if (loaderPaths !== undefined) {
    assertGateExtensionConfigured(ensurePolicyGateOnPaths(loaderPaths), gatePath);
  }
  assertPolicyGateHandlersRegistered();

  const runsDir = workflowProjectPaths(options.projectRoot).runsDir;
  const sealPath = writeSealedPolicy({
    runsDir,
    runId: options.runId,
    capsuleId: options.capsule.capsuleId,
    scriptSha256: options.capsule.script.scriptSha256,
    policy,
  });
  assertSealedMatches({
    sealPath,
    capsuleId: options.capsule.capsuleId,
    taskKey: options.taskKey,
    policySha256,
  });

  return {
    extensionPaths,
    binding: {
      sealPath,
      capsuleId: options.capsule.capsuleId,
      taskKey: options.taskKey,
      cardId: policy.cardId,
      runId: options.runId,
      cwd: options.cwd,
      projectRoot: options.projectRoot,
      policySha256,
    },
  };
}
