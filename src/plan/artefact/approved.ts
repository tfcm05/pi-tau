/**
 * 已批准 planId@rev 的复核：批准记录 = 分发时落盘的 DispatchCapsule。
 * `/workflows run` 在重新分发前用它 fail-closed 校验磁盘上的 plan.md / workflow.js 仍是批准时的字节。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listCapsuleFiles, readCapsule } from "../../sealed-tool-policy/capsule.js";
import { verifyPlanPin } from "../../sealed-tool-policy/verify-plan-pin.js";
import type { DispatchCapsule } from "../../sealed-tool-policy/types.js";
import { stripTodoSection } from "./format.js";
import { buildScriptFromArtefact, ensureTrailingNewline, readWorkflowScript } from "./materialize.js";
import { parsePlanRefId } from "./parse.js";
import { loadPlanArtefact } from "./store.js";
import type { PlanArtefact } from "./types.js";

const BARE_PLAN_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;

/** 视为「已批准」的签发来源：交互批准与自动批（auto-dispatch；yolo-auto/cascade 为旧值只读兼容）；headless-auto 不算。 */
const APPROVED_ISSUERS: ReadonlySet<DispatchCapsule["issuer"]> = new Set([
  "user-approve",
  "auto-dispatch",
  "cascade",
  "yolo-auto",
]);

export const RUN_APPROVED_HINT = "请先在 /plan 里批准（/plan approve <planId@rev>）。";

/** 解析 `<planId>` 或 `<planId>@<rev>`；非法返回 undefined。 */
export function parseRunRef(arg: string | undefined): { planId: string; rev?: number } | undefined {
  const text = arg?.trim();
  if (!text) return undefined;
  const withRev = parsePlanRefId(text);
  const planId = withRev?.planId ?? text;
  if (!BARE_PLAN_ID_RE.test(planId) || /\.md$/i.test(planId)) return undefined;
  if (withRev) return withRev.rev >= 1 ? { planId, rev: withRev.rev } : undefined;
  return { planId };
}

export type ApprovedPlanResult =
  | { ok: true; doc: PlanArtefact; capsule: DispatchCapsule }
  | { ok: false; reason: string };

function fail(reason: string): ApprovedPlanResult {
  return { ok: false, reason: `${reason}${RUN_APPROVED_HINT}` };
}

/**
 * 找出该 plan 已批准的 capsule 并复核磁盘：
 * 无记录 / rev 不符 / plan.md 缺失或契约字节变化 / workflow.js 变化 一律拒绝。
 * 省略 rev 则取最近一次批准（issuedAt 最大，同毫秒再按 rev、capsuleId 降序）。
 */
export function resolveApprovedPlan(
  cwd: string,
  ref: { planId: string; rev?: number },
  capsulesDirectory: string,
): ApprovedPlanResult {
  const doc = loadPlanArtefact(cwd, ref.planId);
  if (!doc) return fail(`找不到计划 ${ref.planId}。`);
  if (ref.rev != null && doc.rev !== ref.rev) {
    return fail(`磁盘上是 ${doc.planId}@${doc.rev}，不是 @${ref.rev}。`);
  }

  const approved: DispatchCapsule[] = [];
  for (const row of listCapsuleFiles(capsulesDirectory)) {
    if (!row.parseOk) continue;
    try {
      const capsule = readCapsule(row.path);
      if (
        capsule.planRef.planId === doc.planId &&
        capsule.planRef.path === doc.path &&
        APPROVED_ISSUERS.has(capsule.issuer) &&
        (ref.rev == null || capsule.planRef.rev === ref.rev)
      ) {
        approved.push(capsule);
      }
    } catch {
      // 损坏的 capsule 不构成批准记录。
    }
  }
  approved.sort(
    (a, b) =>
      b.issuedAt.localeCompare(a.issuedAt) ||
      b.planRef.rev - a.planRef.rev ||
      b.capsuleId.localeCompare(a.capsuleId),
  );
  const capsule = approved[0];
  if (!capsule) {
    return fail(
      ref.rev != null
        ? `${doc.planId}@${ref.rev} 没有批准记录。`
        : `${doc.planId} 没有批准记录。`,
    );
  }
  if (capsule.planRef.rev !== doc.rev) {
    return fail(`最近批准的是 ${doc.planId}@${capsule.planRef.rev}，磁盘上已是 @${doc.rev}。`);
  }

  let planBytes: string;
  try {
    planBytes = stripTodoSection(readFileSync(join(cwd, doc.path), "utf8"));
  } catch {
    return fail(`计划文件 ${doc.path} 无法读取。`);
  }
  const script = ensureTrailingNewline(readWorkflowScript(cwd, doc.planId) ?? buildScriptFromArtefact(doc));
  const pin = verifyPlanPin({
    expectedContentSha256: capsule.planRef.contentSha256,
    expectedScriptSha256: capsule.script.scriptSha256,
    planBytes,
    scriptBytes: script,
  });
  if (!pin.ok) {
    if (pin.code === "content-drift") return fail(`${doc.path} 在批准后被改动。`);
    if (pin.code === "script-drift") return fail(`${doc.planId} 的 workflow.js 在批准后被改动。`);
    return fail(pin.reason);
  }
  return { ok: true, doc, capsule };
}
