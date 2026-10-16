/**
 * DispatchCapsule 签发与落盘（P0：无 merkle / 无签名）。
 */

import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { PlanArtefact } from "../plan/artefact/types.js";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { deriveTaskPolicies } from "./derive.js";
import { sha256Text } from "./hash.js";
import type { DispatchCapsule, TaskPolicy } from "./types.js";

/** UUID v4 形态（签发用 randomUUID；resume/args 必须净化）。 */
const CAPSULE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertValidCapsuleId(capsuleId: string): string {
  const id = capsuleId.trim();
  if (!CAPSULE_ID_RE.test(id)) {
    throw new WorkflowError(
      `provable dispatch: invalid capsuleId (expect UUID, got ${JSON.stringify(capsuleId.slice(0, 64))})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  if (id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new WorkflowError(
      `provable dispatch: capsuleId path traversal rejected`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  return id.toLowerCase();
}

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
  let policies =
    input.policies ??
    deriveTaskPolicies(input.doc.tasks, { projectRoot: input.projectRoot });
  // deep-research 等无 tasks 时也至少一张默认卡（可证明路径不允许空 policies）
  if (!policies.length) {
    policies = deriveTaskPolicies(
      [{ description: input.doc.task || "research", label: "research" }],
      { projectRoot: input.projectRoot },
    );
  }
  if (!policies.length) {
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
  const id = assertValidCapsuleId(capsuleId);
  return join(capsulesDir, `${id}.json`);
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
  assertValidCapsuleId(raw.capsuleId);
  return raw;
}

/**
 * 按 id 加载 capsule：id 非法或文件缺失/损坏一律抛错（有 capsuleId 不降级）。
 */
export function loadCapsuleById(capsulesDirectory: string, capsuleId: string): DispatchCapsule {
  const id = assertValidCapsuleId(capsuleId);
  const path = join(capsulesDirectory, `${id}.json`);
  if (!existsSync(path)) {
    throw new WorkflowError(
      `provable dispatch: capsule file missing for capsuleId=${id}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
  try {
    return readCapsule(path);
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(
      `provable dispatch: capsule unreadable for capsuleId=${id} (${error instanceof Error ? error.message : error})`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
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

export interface CapsuleFileRow {
  id: string;
  path: string;
  mtimeMs?: number;
  bytes?: number;
  parseOk: boolean;
}

/**
 * 只读列出 capsulesDir 下 basename=`UUID.json` 的文件（L-M3 / L3-N2）。
 * 跳过非 UUID 名、子目录、symlink；路径必须落在 dir 内。坏 JSON → parseOk:false，不抛垮。
 */
export function listCapsuleFiles(capsulesDirectory: string): CapsuleFileRow[] {
  let dirReal: string;
  try {
    const st = lstatSync(capsulesDirectory);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    dirReal = realpathSync(capsulesDirectory);
  } catch {
    return [];
  }

  let names: string[];
  try {
    names = readdirSync(dirReal);
  } catch {
    return [];
  }

  const rows: CapsuleFileRow[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".json")) continue;
    const idCandidate = name.slice(0, -".json".length);
    if (!CAPSULE_ID_RE.test(idCandidate)) continue; // L3-N2：拒奇怪名
    if (idCandidate.includes("..") || idCandidate.includes("/") || idCandidate.includes("\\")) continue;

    const lexical = join(dirReal, name);
    let st;
    try {
      st = lstatSync(lexical);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue; // L3-N2：拒 symlink / 非文件

    let fileReal: string;
    try {
      fileReal = realpathSync(lexical);
    } catch {
      continue;
    }
    // 必须仍在 capsulesDir 下（basename 一致）
    if (dirname(fileReal) !== dirReal) continue;
    if (basename(fileReal).toLowerCase() !== name.toLowerCase()) continue;

    const id = idCandidate.toLowerCase();
    let parseOk = false;
    try {
      const raw = JSON.parse(readFileSync(fileReal, "utf8")) as DispatchCapsule;
      parseOk = Boolean(raw && raw.v === 1 && raw.capsuleId && Array.isArray(raw.policies));
      if (parseOk) {
        try {
          assertValidCapsuleId(String(raw.capsuleId));
          parseOk = String(raw.capsuleId).toLowerCase() === id;
        } catch {
          parseOk = false;
        }
      }
    } catch {
      parseOk = false;
    }
    rows.push({
      id,
      path: fileReal,
      mtimeMs: st.mtimeMs,
      bytes: st.size,
      parseOk,
    });
  }
  rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  return rows;
}

export interface FindOrphanCapsuleIdsOpts {
  capsulesDir: string;
  /** 建议近 300；只读 args.capsuleId */
  recentRuns: readonly { args?: unknown }[];
}

export interface FindOrphanCapsuleIdsResult {
  orphans: string[];
  referenced: Set<string>;
  corrupt: number;
  rows: CapsuleFileRow[];
}

function capsuleIdFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object" || args === null) return undefined;
  if (!("capsuleId" in args)) return undefined;
  const raw = (args as { capsuleId?: unknown }).capsuleId;
  if (typeof raw !== "string") return undefined;
  try {
    return assertValidCapsuleId(raw);
  } catch {
    return undefined;
  }
}

/**
 * orphan = 磁盘 UUID ∉ 近 N run 的 args.capsuleId（L-M3）。
 * **不是**「可安全删除」——仅可发现（L3-N1）。
 */
export function findOrphanCapsuleIds(opts: FindOrphanCapsuleIdsOpts): FindOrphanCapsuleIdsResult {
  const referenced = new Set<string>();
  for (const run of opts.recentRuns) {
    const id = capsuleIdFromArgs(run.args);
    if (id) referenced.add(id);
  }
  const rows = listCapsuleFiles(opts.capsulesDir);
  let corrupt = 0;
  const orphans: string[] = [];
  for (const row of rows) {
    if (!row.parseOk) corrupt += 1;
    if (!referenced.has(row.id)) orphans.push(row.id);
  }
  return { orphans, referenced, corrupt, rows };
}
