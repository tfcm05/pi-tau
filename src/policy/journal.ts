/**
 * 策略拒绝侧文件：`<runId>.policy.jsonl`（与 agent journal 并列，不进重放键）。
 * P1：事件亦可写入主运行 snapshot.logs / 可选 HMAC；本 sidecar 仍保留作审计副本。
 */

import { join } from "node:path";
import { type PersistenceFsLayer } from "../infra/persistence/fs.js";
import type { PolicyDeniedEvent } from "./types.js";

const POLICY_SIDECAR_EXTENSION = ".policy.jsonl";

export function policySidecarPath(runsDir: string, runId: string): string {
  return join(runsDir, `${runId}${POLICY_SIDECAR_EXTENSION}`);
}

export function appendPolicyDenied(
  fs: PersistenceFsLayer,
  runsDir: string,
  runId: string,
  event: PolicyDeniedEvent,
): boolean {
  if (
    event?.type !== "policy.denied" ||
    !event.capsuleId ||
    !event.taskKey ||
    !event.cardId ||
    !event.reason
  ) {
    return false;
  }
  try {
    fs.appendFileSync(policySidecarPath(runsDir, runId), `${JSON.stringify(event)}\n`);
    return true;
  } catch (error) {
    console.warn(
      `[policy] appendPolicyDenied failed for run ${runId}:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}

export function readPolicyDenied(
  fs: PersistenceFsLayer,
  runsDir: string,
  runId: string,
): PolicyDeniedEvent[] {
  const path = policySidecarPath(runsDir, runId);
  let raw: string;
  try {
    if (!fs.existsSync(path)) return [];
    raw = fs.readFileSync(path, "utf-8");
  } catch {
    return [];
  }
  const out: PolicyDeniedEvent[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const ev = JSON.parse(t) as PolicyDeniedEvent;
      if (ev?.type === "policy.denied" && ev.capsuleId && ev.taskKey && ev.cardId && ev.reason) {
        out.push(ev);
      }
    } catch {
      continue;
    }
  }
  return out;
}
