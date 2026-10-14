import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WORKFLOW_EXTENSION_VERSION } from "./reload.js";

export type CommandOwner = "builtin" | "saved";

/**
 * 归属记录：附带认领时间与扩展版本，供 stale 判定。
 * - extensionVersion：认领时使用中的扩展版本。版本不同说明该认领来自
 *   其他版本（扩展更新重载后旧认领立即失效），可被接管。
 * - claimedAt：最后一次成功认领/刷新的时间。同版本内久未刷新的记录
 *   （如已删除的保存 workflow 遗留的“saved”归属）视为过期，允许接管。
 */
interface CommandOwnerRecord {
  owner: CommandOwner;
  claimedAt: number;
  extensionVersion: string;
}

/** 同版本内记录可被接管前必须经过的空窗期（毫秒）。 */
const STALE_OWNER_WINDOW_MS = 5 * 60 * 1000;

type CommandOwners = Map<string, CommandOwnerRecord>;
type RegistryCarrier = { [commandOwnersKey]?: CommandOwners };

const commandOwnersKey = Symbol.for("pi-dynamic-workflows.command-owners");
const fallbackRegistries = new WeakMap<object, CommandOwners>();

function registryFor(pi: ExtensionAPI): CommandOwners {
  const carrier = pi as unknown as RegistryCarrier;
  const existing = carrier[commandOwnersKey];
  // 宿主或其他扩展可能预占此 Symbol 键（普通赋值或 defineProperty）。
  // 只接受真正的 Map，忽略非 Map 的预占（null/{} 等）并走新建路径，否则
  // 后续 registry.get() 会因非 Map 而抛错，导致保存/注册 DoS。
  if (existing instanceof Map) return existing;

  const registry: CommandOwners = new Map();
  try {
    Object.defineProperty(carrier, commandOwnersKey, {
      configurable: false,
      enumerable: false,
      value: registry,
      writable: false,
    });
    return registry;
  } catch {
    // 冻结的或宿主提供的 API 对象无法承载跨重载稳定的 symbol；
    // 在该 API 对象的生命周期内保留归属作为安全回退。
    const fallback = fallbackRegistries.get(pi as object);
    if (fallback) return fallback;
    fallbackRegistries.set(pi as object, registry);
    return registry;
  }
}

export function isCommandRegistered(pi: ExtensionAPI, name: string): boolean {
  try {
    return (pi.getCommands?.() ?? []).some((command: { name: string }) => command.name === name);
  } catch {
    return false;
  }
}

export function commandOwner(pi: ExtensionAPI, name: string): CommandOwner | undefined {
  const record = registryFor(pi).get(name);
  return record?.owner;
}

/**
 * 认领命令名（仅在本扩展成功注册之后调用）。
 *
 * stale 判定：记录允许被接管当且仅当它来自其他版本，或同版本内
 * 已超过 {@link STALE_OWNER_WINDOW_MS} 未刷新（例如草稿 workflow 已删除但
 * 注册记录残留）。这防止“只增不减”的归属表被删后的幽灵记录霸占，也防止
 * 同版本并发副本（双实例）互抢同一名字——近期不同 owner 的认领会被拒绝。
 */
export function claimCommand(pi: ExtensionAPI, name: string, owner: CommandOwner): boolean {
  const registry = registryFor(pi);
  const current = registry.get(name);
  if (!current) {
    registry.set(name, { owner, claimedAt: nowMs(), extensionVersion: WORKFLOW_EXTENSION_VERSION });
    return true;
  }
  if (current.owner === owner) {
    // 同主刷新：更新 claimedAt，保持最新。
    current.claimedAt = nowMs();
    current.extensionVersion = WORKFLOW_EXTENSION_VERSION;
    return true;
  }
  const stale =
    current.extensionVersion !== WORKFLOW_EXTENSION_VERSION ||
    nowMs() - current.claimedAt > STALE_OWNER_WINDOW_MS;
  if (!stale) return false;
  registry.set(name, { owner, claimedAt: nowMs(), extensionVersion: WORKFLOW_EXTENSION_VERSION });
  return true;
}

/**
 * 释放认领（例如保存的 workflow 被删除后不再占用这个名字）。仅当确有
 * 记录且属于本扩展版本写入时删除；无记录时静默成功（幂等）。
 */
export function unclaimCommand(pi: ExtensionAPI, name: string): void {
  const registry = registryFor(pi);
  const current = registry.get(name);
  if (!current || current.extensionVersion !== WORKFLOW_EXTENSION_VERSION) return;
  registry.delete(name);
}

function nowMs(): number {
  return Date.now();
}