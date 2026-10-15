/**
 * 进程内绑定：密封路径发现（并发安全）。
 * 整卡只在密封文件里；此处仅 path + 元数据。
 * 发现顺序：ALS → sessionId Map（gate 经 ctx.sessionManager.getSessionId）。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { PolicyDeniedEvent } from "./types.js";

export interface PolicySealBinding {
  sealPath: string;
  capsuleId: string;
  taskKey: string;
  cardId: string;
  runId: string;
  cwd: string;
  projectRoot: string;
  /** 签发时策略卡哈希；gate 比对密封内容防漂移。 */
  policySha256: string;
}

const sealAls = new AsyncLocalStorage<PolicySealBinding>();

/** sessionId → binding（ALS 未传播时的后备；gate 必须按 session 读取）。 */
const bySession = new Map<string, PolicySealBinding>();

type DeniedListener = (event: PolicyDeniedEvent) => void;
const deniedListeners = new Set<DeniedListener>();

export function runWithPolicySeal<T>(binding: PolicySealBinding, fn: () => Promise<T>): Promise<T> {
  return sealAls.run(binding, fn);
}

export function getActivePolicySeal(): PolicySealBinding | undefined {
  return sealAls.getStore();
}

export function bindPolicySession(sessionId: string, binding: PolicySealBinding): void {
  bySession.set(sessionId, binding);
}

export function unbindPolicySession(sessionId: string): void {
  bySession.delete(sessionId);
}

export function getPolicySealForSession(sessionId: string | undefined): PolicySealBinding | undefined {
  if (!sessionId) return undefined;
  return bySession.get(sessionId);
}

export function resolvePolicySeal(sessionId?: string): PolicySealBinding | undefined {
  return getActivePolicySeal() ?? getPolicySealForSession(sessionId);
}

export function onPolicyDenied(listener: DeniedListener): () => void {
  deniedListeners.add(listener);
  return () => deniedListeners.delete(listener);
}

export function emitPolicyDenied(event: PolicyDeniedEvent): void {
  for (const listener of deniedListeners) {
    try {
      listener(event);
    } catch {
      // 监听失败不得放行工具
    }
  }
}
