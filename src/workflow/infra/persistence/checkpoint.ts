import { isDeepStrictEqual } from "node:util";
import type { JournalEntry } from "./journal.js";
import type { StorePreconditions } from "../runtime/shared-store.js";

export const CHECKPOINT_VERSION = 2;
export interface CallCheckpoint extends JournalEntry {
  runId: string;
  attemptSeq: number;
  storeBefore: StorePreconditions;
  storeDelta: Record<string, unknown>;
  /** 命名会话线程即使结果已提交，也要求实时执行。 */
  replayable: boolean;
}

export interface CommittedCheckpoint extends CallCheckpoint {
  executionSeq: number;
  settlement: "succeeded";
  v: typeof CHECKPOINT_VERSION;
}

const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function isCheckpoint(value: unknown): value is CommittedCheckpoint {
  return isRecord(value) && value.v === CHECKPOINT_VERSION && value.settlement === "succeeded" &&
    typeof value.runId === "string" && typeof value.hash === "string" && typeof value.replayable === "boolean" &&
    typeof value.index === "number" && Number.isSafeInteger(value.index) && value.index >= 0 &&
    typeof value.executionSeq === "number" && Number.isSafeInteger(value.executionSeq) && value.executionSeq >= 0 &&
    typeof value.attemptSeq === "number" && Number.isSafeInteger(value.attemptSeq) && value.attemptSeq > 0 &&
    Object.hasOwn(value, "result") && isRecord(value.storeDelta) && isRecord(value.storeBefore) &&
    Object.values(value.storeBefore).every((digest) => digest === null || typeof digest === "string" && digestPattern.test(digest)) &&
    Object.keys(value.storeDelta).every((key) => Object.hasOwn(value.storeBefore as object, key)) &&
    (value.hostGate === undefined || isRecord(value.hostGate) && value.hostGate.fingerprint === value.hash && typeof value.hostGate.cwd === "string") &&
    (value.boundary === undefined || isRecord(value.boundary) &&
      typeof value.boundary.boundarySha256 === "string" && digestPattern.test(value.boundary.boundarySha256));
}

/** 校验真正跨过索引头提交点的载荷。 */
export function encodeCheckpoint(checkpoint: CommittedCheckpoint): string {
  const json = JSON.stringify(checkpoint);
  if (Buffer.byteLength(json) > MAX_CHECKPOINT_BYTES) throw new Error("workflow checkpoint exceeds 8 MiB");
  const stored: unknown = JSON.parse(json);
  if (!isCheckpoint(stored) || !isDeepStrictEqual(stored.result, checkpoint.result)) {
    throw new Error("workflow checkpoint result must round-trip as JSON");
  }
  return json;
}
