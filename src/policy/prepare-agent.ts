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
import { assertPolicyGateLoadedByHostLoader } from "./loader-probe.js";
import type { DispatchCapsule } from "./types.js";
import { writeSealedPolicy } from "./seal.js";
import { ensurePolicyGateOnPaths, resolvePolicyGateExtensionPath } from "./paths.js";
import type { PolicySealBinding } from "./bind.js";
import { workflowProjectPaths } from "../infra/persistence/paths.js";
import { sha256Json, sha256Text } from "./hash.js";


/** MF1：复核时与 materialize 一致，忽略残留 ## 待办（不进 contentSha）。 */
function stripTodoSection(markdown: string): string {
  return markdown.replace(/\n##\s*待办\s*\n[\s\S]*?(?=\n##\s|\n#\s|$)/gi, "\n");
}

export async function prepareAgentPolicyGate(options: {
  capsule: DispatchCapsule;
  taskKey: string;
  runId: string;
  cwd: string;
  projectRoot: string;
  /** 将进入 loader 的路径；必须已含（或经 ensure 后含）真 gate。 */
  subagentExtensionPaths?: string[];
  /**
   * 若提供，则必须与 extensionPaths 一样含真 gate（防 prepared 列表与 loader 脱节）。
   * **undefined = 不校验 loader 列表**，仅断言 ensure 后的 extensionPaths（返回值）。
   * 受管路径 execute/impl 总会传入与 subagent 同源的列表；直接 API 只传 capsule 时
   * 仍只靠 ensure 后的路径——与「runner 只读 prepared 列表」叙事一致。
   */
  loaderExtensionPaths?: string[];
}): Promise<{ binding: PolicySealBinding; extensionPaths: string[] }> {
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
    const content = stripTodoSection(readFileSync(abs, "utf8"));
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
  // loader 列表必须**未经 ensure** 就能通过断言（ensure 不得掩盖缺 gate）。
  // 先 ensure 再断言会假绿（测不出「loader 丢了 gate」）。
  if (options.loaderExtensionPaths !== undefined) {
    assertGateExtensionConfigured(options.loaderExtensionPaths, gatePath);
  }
  assertPolicyGateHandlersRegistered();
  // 真宿主 loader 加载磁盘 gate（非工厂 mock）；失败 fail-closed。
  await assertPolicyGateLoadedByHostLoader({ cwd: options.cwd, gatePath });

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
