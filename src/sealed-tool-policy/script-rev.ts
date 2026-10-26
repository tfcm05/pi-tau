/**
 * saved / 运行 scriptRev：resume 时哈希漂移 → confirm（无 UI 则失败）。
 */

import { sha256Text } from "./hash.js";
import { verifyPlanPin } from "./verify-plan-pin.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";

export function scriptSha256Of(script: string): string {
  return sha256Text(script);
}

export interface ScriptRevCheckInput {
  /** 运行记录里的脚本。 */
  runScript: string;
  /** capsule / args 上钉住的哈希；缺省则跳过。 */
  expectedSha256?: string;
  scriptRev?: number;
  /**
   * 有 UI 时传入；返回 false 表示用户拒绝继续。
   * 无 UI / 测试：省略 → 漂移即抛错。
   */
  confirm?: (message: string) => Promise<boolean>;
}

/**
 * 若 expectedSha256 存在且与 runScript 不一致：
 * - 有 confirm → 询问；拒绝则抛错
 * - 无 confirm → 直接抛错（headless / 测试）
 */
export async function assertScriptRevOrConfirm(input: ScriptRevCheckInput): Promise<void> {
  if (!input.expectedSha256) return;
  const pin = verifyPlanPin({
    expectedScriptSha256: input.expectedSha256,
    scriptBytes: input.runScript,
  });
  if (pin.ok) return;
  const actual = scriptSha256Of(input.runScript);
  const rev = input.scriptRev != null ? ` (scriptRev=${input.scriptRev})` : "";
  const message =
    `脚本内容与批准时的 capsule 不一致${rev}。` +
    `expected=${input.expectedSha256.slice(0, 12)}… actual=${actual.slice(0, 12)}…`;
  if (input.confirm) {
    const ok = await input.confirm(message + "\n仍用当前脚本继续？");
    if (!ok) {
      throw new WorkflowError(message, WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, { recoverable: false });
    }
    return;
  }
  throw new WorkflowError(message, WorkflowErrorCode.SCRIPT_VALIDATION_ERROR, { recoverable: false });
}

/** 从运行 args 提取 capsule 钉扎的脚本哈希。 */
export function scriptPinFromArgs(args: unknown): { scriptSha256?: string; scriptRev?: number } {
  if (!args || typeof args !== "object") return {};
  const a = args as Record<string, unknown>;
  return {
    scriptSha256: typeof a.scriptSha256 === "string" ? a.scriptSha256 : undefined,
    scriptRev: typeof a.scriptRev === "number" ? a.scriptRev : undefined,
  };
}
