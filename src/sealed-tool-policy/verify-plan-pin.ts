/**
 * 计划/脚本钉扎哈希的唯一核对入口。
 * materialize 后的 pin、capsule 再跑、prepare-agent、resume scriptRev 均经此，勿再散落 sha assert。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Text } from "./hash.js";
import { stripTodoSection } from "../plan/artefact/format.js";

export type VerifyPlanPinOk = {
  ok: true;
  contentSha256?: string;
  scriptSha256?: string;
};

export type VerifyPlanPinFail = {
  ok: false;
  reason: string;
  code: "missing-plan" | "content-drift" | "script-drift" | "missing-input";
};

export type VerifyPlanPinResult = VerifyPlanPinOk | VerifyPlanPinFail;

export interface VerifyPlanPinInput {
  expectedContentSha256?: string;
  expectedScriptSha256?: string;
  /** 已读计划字节（应已 strip 待办）；与 planPath 二选一 */
  planBytes?: string;
  /** 相对 projectRoot 的计划路径 */
  planPath?: string;
  projectRoot?: string;
  /** 脚本全文（尾换行应与签发时一致） */
  scriptBytes?: string;
}

function loadPlanBytes(projectRoot: string, planPath: string): string | undefined {
  const abs = join(projectRoot, planPath);
  if (!existsSync(abs)) return undefined;
  return stripTodoSection(readFileSync(abs, "utf8"));
}

/**
 * 核对钉扎哈希。至少提供一对 expected + 实际来源。
 * - 计划：`expectedContentSha256` + (`planBytes` | `planPath`+`projectRoot`)
 * - 脚本：`expectedScriptSha256` + `scriptBytes`
 */
export function verifyPlanPin(input: VerifyPlanPinInput): VerifyPlanPinResult {
  const hasContent = Boolean(input.expectedContentSha256);
  const hasScript = Boolean(input.expectedScriptSha256);
  if (!hasContent && !hasScript) {
    return { ok: false, reason: "verifyPlanPin: no expected hash", code: "missing-input" };
  }

  let contentSha256: string | undefined;
  if (hasContent) {
    let bytes = input.planBytes;
    if (bytes == null) {
      if (!input.planPath || !input.projectRoot) {
        return {
          ok: false,
          reason: "verifyPlanPin: planBytes or planPath+projectRoot required",
          code: "missing-input",
        };
      }
      bytes = loadPlanBytes(input.projectRoot, input.planPath);
      if (bytes == null) {
        return {
          ok: false,
          reason: `plan file missing for contentSha256 check (${input.planPath})`,
          code: "missing-plan",
        };
      }
    }
    contentSha256 = sha256Text(bytes);
    if (contentSha256 !== input.expectedContentSha256) {
      return {
        ok: false,
        reason: "plan contentSha256 drift (fail-closed)",
        code: "content-drift",
      };
    }
  }

  let scriptSha256: string | undefined;
  if (hasScript) {
    if (input.scriptBytes == null) {
      return {
        ok: false,
        reason: "verifyPlanPin: scriptBytes required for script pin",
        code: "missing-input",
      };
    }
    scriptSha256 = sha256Text(input.scriptBytes);
    if (scriptSha256 !== input.expectedScriptSha256) {
      return {
        ok: false,
        reason: "scriptSha256 drift (fail-closed)",
        code: "script-drift",
      };
    }
  }

  return { ok: true, contentSha256, scriptSha256 };
}

/** 已算好的两边哈希比对（dispatch rematerialize vs 批准 pin）。 */
export function verifyPlanPinHashes(
  actual: { contentSha256: string; scriptSha256: string },
  expected: { contentSha256: string; scriptSha256: string },
): VerifyPlanPinResult {
  if (actual.contentSha256 !== expected.contentSha256) {
    return { ok: false, reason: "plan contentSha256 drift (fail-closed)", code: "content-drift" };
  }
  if (actual.scriptSha256 !== expected.scriptSha256) {
    return { ok: false, reason: "scriptSha256 drift (fail-closed)", code: "script-drift" };
  }
  return {
    ok: true,
    contentSha256: actual.contentSha256,
    scriptSha256: actual.scriptSha256,
  };
}
