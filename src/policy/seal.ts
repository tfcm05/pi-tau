/**
 * 唯一注入通道：<runDir>/policies/<taskKey>.json
 * 扩展只读此文件；不经 env 传整卡。
 * 写入后 chmod 0444；gate 侧再用 binding.policySha256 钉扎。
 */

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sha256Json } from "./hash.js";
import type { SealedTaskPolicy, TaskPolicy } from "./types.js";

export function runArtifactDir(runsDir: string, runId: string): string {
  return join(runsDir, runId);
}

/** 与密封文件名同构：非 [A-Za-z0-9._-] 折成 -，去首尾 -；空则 "task"。 */
export function safePolicyFileStem(taskKey: string): string {
  return taskKey.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "task";
}

export function sealedPolicyPath(runsDir: string, runId: string, taskKey: string): string {
  const safe = safePolicyFileStem(taskKey);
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
  const policySha256 = sha256Json(options.policy);
  const sealed: SealedTaskPolicy = {
    v: 1,
    capsuleId: options.capsuleId,
    taskKey: options.policy.taskKey,
    cardId: options.policy.cardId,
    scriptSha256: options.scriptSha256,
    policySha256,
    policy: options.policy,
    sealedAt: new Date().toISOString(),
  };
  // MF1：同 stem 不同 taskKey → fail-closed，禁止覆盖密封卡
  if (existsSync(path)) {
    try {
      const existing = readSealedPolicy(path);
      if (existing.taskKey !== options.policy.taskKey) {
        throw new Error(
          `sealed policy stem collision: path ${path} holds taskKey ${JSON.stringify(existing.taskKey)}, refusing ${JSON.stringify(options.policy.taskKey)}`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("stem collision")) throw err;
      // 损坏/不可读：仍拒绝覆盖，避免静默毁掉不明卡
      throw new Error(
        `sealed policy exists at ${path} but cannot verify taskKey; refusing overwrite (${err instanceof Error ? err.message : err})`,
      );
    }
    try {
      chmodSync(path, 0o644);
    } catch {
      try {
        unlinkSync(path);
      } catch {
        /* 下面 write 会再报 */
      }
    }
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(sealed, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o444);
  } catch {
    // 部分 FS 不支持 chmod；gate 仍靠 policySha256 钉扎
  }
  return path;
}

export function readSealedPolicy(path: string): SealedTaskPolicy {
  const raw = JSON.parse(readFileSync(path, "utf8")) as SealedTaskPolicy;
  if (!raw || raw.v !== 1 || !raw.policy || !raw.capsuleId || !raw.taskKey || !raw.cardId) {
    throw new Error(`invalid sealed TaskPolicy at ${path}`);
  }
  if (!raw.policySha256) {
    // 旧密封无哈希：现场补算，gate 仍会与 binding 比对
    raw.policySha256 = sha256Json(raw.policy);
  }
  return raw;
}

export function sealedPolicyExists(path: string): boolean {
  return existsSync(path);
}
