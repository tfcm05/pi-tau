/**
 * 唯一注入通道：<runDir>/policies/<taskKey>.json
 * 扩展只读此文件；不经 env 传整卡。
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SealedTaskPolicy, TaskPolicy } from "./types.js";

export function runArtifactDir(runsDir: string, runId: string): string {
  return join(runsDir, runId);
}

export function sealedPolicyPath(runsDir: string, runId: string, taskKey: string): string {
  const safe = taskKey.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "task";
  return join(runsDir, runId, "policies", `${safe}.json`);
}

export function writeSealedPolicy(options: {
  runsDir: string;
  runId: string;
  capsuleId: string;
  scriptSha256?: string;
  policy: TaskPolicy;
}): string {
  const path = sealedPolicyPath(options.runsDir, options.runId, options.policy.taskKey);
  mkdirSync(dirname(path), { recursive: true });
  const sealed: SealedTaskPolicy = {
    v: 1,
    capsuleId: options.capsuleId,
    taskKey: options.policy.taskKey,
    cardId: options.policy.cardId,
    scriptSha256: options.scriptSha256,
    policy: options.policy,
    sealedAt: new Date().toISOString(),
  };
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(sealed, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return path;
}

export function readSealedPolicy(path: string): SealedTaskPolicy {
  const raw = JSON.parse(readFileSync(path, "utf8")) as SealedTaskPolicy;
  if (!raw || raw.v !== 1 || !raw.policy || !raw.capsuleId || !raw.taskKey || !raw.cardId) {
    throw new Error(`invalid sealed TaskPolicy at ${path}`);
  }
  return raw;
}

export function sealedPolicyExists(path: string): boolean {
  return existsSync(path);
}
