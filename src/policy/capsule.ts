/**
 * DispatchCapsule 签发与落盘（P0：无 merkle / 无签名）。
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PlanArtefact } from "../plan/artefact/types.js";
import { deriveTaskPolicies } from "./derive.js";
import { sha256Text } from "./hash.js";
import type { DispatchCapsule, TaskPolicy } from "./types.js";

export interface IssueCapsuleInput {
  doc: PlanArtefact;
  /** 计划文件全文（钉 contentSha256）。 */
  planContent: string;
  script: string;
  savedName: string;
  scriptRev?: number;
  issuer: DispatchCapsule["issuer"];
  projectRoot: string;
  policies?: TaskPolicy[];
}

export function issueCapsule(input: IssueCapsuleInput): DispatchCapsule {
  const policies =
    input.policies ??
    deriveTaskPolicies(input.doc.tasks, { projectRoot: input.projectRoot });
  if (!policies.length && input.doc.scriptTemplate !== "deep-research") {
    throw new Error(`capsule: no TaskPolicy for plan ${input.doc.planId}@${input.doc.rev}`);
  }
  return {
    v: 1,
    capsuleId: randomUUID(),
    planRef: {
      planId: input.doc.planId,
      rev: input.doc.rev,
      path: input.doc.path,
      contentSha256: sha256Text(input.planContent),
    },
    script: {
      savedName: input.savedName,
      scriptRev: input.scriptRev ?? 1,
      scriptSha256: sha256Text(input.script),
      template: input.doc.scriptTemplate || "plan",
    },
    budget: {
      ...(input.doc.budget.tokenBudget != null ? { tokenBudget: input.doc.budget.tokenBudget } : {}),
      ...(input.doc.budget.maxAgents != null ? { maxAgents: input.doc.budget.maxAgents } : {}),
    },
    policies,
    issuedAt: new Date().toISOString(),
    issuer: input.issuer,
  };
}

export function capsulePath(capsulesDir: string, capsuleId: string): string {
  return join(capsulesDir, `${capsuleId}.json`);
}

export function writeCapsule(capsulesDir: string, capsule: DispatchCapsule): string {
  mkdirSync(capsulesDir, { recursive: true });
  const path = capsulePath(capsulesDir, capsule.capsuleId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(capsule, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}

export function readCapsule(path: string): DispatchCapsule {
  const raw = JSON.parse(readFileSync(path, "utf8")) as DispatchCapsule;
  if (!raw || raw.v !== 1 || !raw.capsuleId || !Array.isArray(raw.policies)) {
    throw new Error(`invalid DispatchCapsule at ${path}`);
  }
  return raw;
}

export function capsuleExists(path: string): boolean {
  return existsSync(path);
}

export function findPolicy(capsule: DispatchCapsule, taskKey: string): TaskPolicy | undefined {
  return capsule.policies.find((p) => p.taskKey === taskKey);
}

/** args 里携带的轻量指针（整卡另存文件）。 */
export function capsuleArgsPointer(capsule: DispatchCapsule): Record<string, unknown> {
  return {
    capsuleId: capsule.capsuleId,
    scriptRev: capsule.script.scriptRev,
    scriptSha256: capsule.script.scriptSha256,
    planRef: {
      planId: capsule.planRef.planId,
      rev: capsule.planRef.rev,
      path: capsule.planRef.path,
      contentSha256: capsule.planRef.contentSha256,
    },
  };
}
