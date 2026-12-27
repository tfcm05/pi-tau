import { createHash } from "node:crypto";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { WorkflowError, WorkflowErrorCode } from "./errors.js";

export const MAX_STORE_KEYS = 10_000;
export const MAX_STORE_VALUE_BYTES = 1_000_000;

/** 前置条件为 null 表示该键不存在；JSON 的 null 本身也有摘要。 */
export type StorePreconditions = Record<string, string | null>;
export interface PreparedStoreCommit {
  storeBefore: StorePreconditions;
  storeDelta: Record<string, unknown>;
  /** 在 checkpoint 提交之后同步发布，不再做第二次可能失败的校验。 */
  publish(): void;
}

interface Cell { value: unknown; digest: string }
interface StoreAttempt {
  put(key: string, value: unknown): void;
  read(key: string): { found: boolean; value: unknown };
  prepare(): PreparedStoreCommit;
  close(): void;
}

function makeCell(value: unknown): Cell {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("store write rejected: value is not JSON-serializable");
  const size = Buffer.byteLength(typeof value === "string" ? value : json);
  if (size > MAX_STORE_VALUE_BYTES) throw new Error(`store write rejected: value serializes to ${size} bytes (limit ${MAX_STORE_VALUE_BYTES})`);
  return { value: JSON.parse(json), digest: createHash("sha256").update(json).digest("hex") };
}

/** 只有已提交的值在单次尝试之外可见，跨嵌套帧时亦然。 */
export class SharedStore {
  private readonly map = new Map<string, Cell>();
  private readonly replayed = new Set<string>();

  private assertCapacity(added: number): void {
    if (this.map.size + added > MAX_STORE_KEYS) throw new Error(`store write rejected: store limit reached (${MAX_STORE_KEYS} keys)`);
  }

  put(key: string, value: unknown): void {
    this.assertCapacity(this.map.has(key) ? 0 : 1);
    this.map.set(key, makeCell(value));
  }

  get(key: string): unknown { return structuredClone(this.map.get(key)?.value); }
  has(key: string): boolean { return this.map.has(key); }
  snapshot(): Record<string, unknown> {
    return structuredClone(Object.fromEntries([...this.map].map(([key, cell]) => [key, cell.value])));
  }

  beginAttempt(): StoreAttempt {
    const seen = new Map<string, Cell | undefined>();
    const writes = new Map<string, Cell>();
    let added = 0;
    let open = true;
    const assertOpen = () => { if (!open) throw new Error("store attempt is closed"); };
    const observe = (key: string): Cell | undefined => {
      if (!seen.has(key)) seen.set(key, this.map.get(key));
      return seen.get(key);
    };
    return {
      put: (key, value) => {
        assertOpen();
        const addsKey = !observe(key) && !writes.has(key);
        this.assertCapacity(added + Number(addsKey));
        writes.set(key, makeCell(value));
        added += Number(addsKey);
      },
      read: (key) => {
        assertOpen();
        const cell = writes.get(key) ?? observe(key);
        return { found: cell !== undefined, value: structuredClone(cell?.value) };
      },
      prepare: () => {
        assertOpen();
        open = false;
        for (const [key, before] of seen) {
          // 实时提交比较的是 cell 身份，其间写入的等值内容也算变更。
          if (this.map.get(key) !== before) {
            throw new WorkflowError(`store changed since this call observed key ${JSON.stringify(key)}`,
              WorkflowErrorCode.STORE_CONFLICT, { origin: "agent", retryable: false });
          }
        }
        this.assertCapacity(added);
        return {
          storeBefore: Object.fromEntries([...seen].map(([key, cell]) => [key, cell?.digest ?? null])),
          storeDelta: structuredClone(Object.fromEntries([...writes].map(([key, cell]) => [key, cell.value]))),
          publish: () => { for (const [key, cell] of writes) this.map.set(key, cell); },
        };
      },
      close: () => { open = false; seen.clear(); writes.clear(); },
    };
  }

  matches(before: StorePreconditions): boolean {
    return Object.entries(before).every(([key, digest]) => (this.map.get(key)?.digest ?? null) === digest);
  }

  /** 在本执行视图内，每个调用只应用一次；绝不部分应用 delta。 */
  replay(callId: string, before: StorePreconditions, delta: Record<string, unknown>): boolean {
    if (this.replayed.has(callId)) return true;
    if (!this.matches(before)) return false;
    const writes = Object.entries(delta).map(([key, value]) => {
      if (!Object.hasOwn(before, key)) throw new Error("checkpoint Store write has no precondition");
      return [key, makeCell(value)] as const;
    });
    this.assertCapacity(writes.filter(([key]) => !this.map.has(key)).length);
    for (const [key, cell] of writes) this.map.set(key, cell);
    this.replayed.add(callId);
    return true;
  }

  dispose(): void { this.map.clear(); this.replayed.clear(); }
}

export function createAgentStoreTools(attempt: StoreAttempt): ToolDefinition[] {
  const storePut = defineTool({
    name: "store_put",
    label: "Store Put",
    description: "Stage a value in this attempt. Other calls see it only after this call commits. Concurrent changes to an observed key can reject the commit.",
    promptSnippet: "Stage a value for the shared store",
    parameters: Type.Object({
      key: Type.String({ description: "The key to store the value under." }),
      value: Type.Any({ description: "A JSON-serializable value." }),
    }),
    async execute(_id: string, params: { key: string; value: unknown }) {
      attempt.put(params.key, params.value);
      return {
        content: [{ type: "text", text: `Staged value under key "${params.key}".` }],
        details: { key: params.key },
      };
    },
  }) as unknown as ToolDefinition;

  const storeGet = defineTool({
    name: "store_get",
    label: "Store Get",
    description: "Read this attempt's staged value or an observed committed value. Never reads another attempt's uncommitted writes.",
    promptSnippet: "Read a value from the shared store",
    parameters: Type.Object({ key: Type.String({ description: "The key to read." }) }),
    async execute(_id: string, params: { key: string }) {
      const { found, value } = attempt.read(params.key);
      const text = found ? `Value for key "${params.key}": ${JSON.stringify(value)}` : `Key "${params.key}" not found in store.`;
      return {
        content: [{ type: "text", text }],
        details: { key: params.key, value: found ? value : null, found },
      };
    },
  }) as unknown as ToolDefinition;
  return [storePut, storeGet];
}
