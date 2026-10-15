/**
 * Journal / policy.denied 行完整性：本地 HMAC-SHA256。
 * 密钥落在项目工作流根目录（与 runs 同级，本机同权——防手滑/无钥篡改，
 * **不是**跨信任边界证明；能改 sidecar 的通常也能读 key）。
 * 读侧校验失败 → 标记 unverified，不静默吞掉。
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workflowProjectPaths } from "../infra/persistence/paths.js";
import type { PolicyDeniedEvent } from "./types.js";

const KEY_FILE = "journal-hmac.key";

export function journalHmacKeyPath(projectRoot: string): string {
  return join(workflowProjectPaths(projectRoot).rootDir, KEY_FILE);
}

/** 只读加载本地 HMAC 密钥；不存在则 null（verify 路径不得建键）。 */
export function loadJournalHmacKey(projectRoot: string): Buffer | null {
  const path = journalHmacKeyPath(projectRoot);
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8").trim();
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, "hex");
  // 非预期格式：仍用文件字节当密钥材料（稳定），不覆盖用户文件
  return Buffer.from(raw);
}

/** 确保密钥存在（签名路径）；仅在缺失时写盘一次。 */
export function ensureJournalHmacKey(projectRoot: string): Buffer {
  const existing = loadJournalHmacKey(projectRoot);
  if (existing) return existing;
  const path = journalHmacKeyPath(projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, `${key.toString("hex")}\n`, { mode: 0o600 });
  return key;
}

/** @deprecated 兼容别名：签名侧请用 ensureJournalHmacKey；校验侧用 loadJournalHmacKey。 */
export function loadOrCreateJournalHmacKey(projectRoot: string): Buffer {
  return ensureJournalHmacKey(projectRoot);
}

/** 对已序列化的 journal 行（无尾换行）计算 HMAC hex。 */
export function macJournalLine(key: Buffer, line: string): string {
  return createHmac("sha256", key).update(line, "utf8").digest("hex");
}

export function verifyJournalMac(key: Buffer, line: string, mac: string): boolean {
  if (!mac || !/^[0-9a-fA-F]{64}$/.test(mac)) return false;
  const expected = Buffer.from(macJournalLine(key, line), "hex");
  const actual = Buffer.from(mac, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

/** 规范化 denied 事件（不含 hmac）→ 稳定 JSON 行。 */
export function canonicalDeniedLine(event: Omit<PolicyDeniedEvent, "hmac">): string {
  const { type, capsuleId, taskKey, cardId, reason, toolName, at } = event;
  return JSON.stringify({ type, capsuleId, taskKey, cardId, reason, toolName, at });
}

export function signPolicyDenied(projectRoot: string, event: PolicyDeniedEvent): PolicyDeniedEvent {
  const key = ensureJournalHmacKey(projectRoot);
  const { hmac: _drop, ...rest } = event;
  const line = canonicalDeniedLine(rest);
  return { ...rest, hmac: macJournalLine(key, line) };
}

export type DeniedVerifyStatus = "ok" | "missing" | "bad" | "no-key";

export function verifyPolicyDenied(
  projectRoot: string,
  event: PolicyDeniedEvent,
): DeniedVerifyStatus {
  if (!event.hmac) return "missing";
  const key = loadJournalHmacKey(projectRoot);
  if (!key) return "no-key";
  try {
    const { hmac, ...rest } = event;
    const line = canonicalDeniedLine(rest);
    return verifyJournalMac(key, line, hmac) ? "ok" : "bad";
  } catch {
    return "bad";
  }
}
