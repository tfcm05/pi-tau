/**
 * 真宿主 loader 探测：经 Pi SDK `discoverAndLoadExtensions` 加载磁盘上的
 * policy-gate，断言 `tool_call` 已注册。
 *
 * 比 `assertPolicyGateHandlersRegistered`（工厂 mock）更接近子会话真实加载路径；
 * 仍不是完整 `createAgentSession` / LLM 回合——那些会引入网络与非确定 flaky。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../infra/runtime/errors.js";
import { resolvePolicyGateExtensionPath } from "./paths.js";

export type LoaderProbeResult = {
  gatePath: string;
  resolvedPath: string;
  handlerEvents: string[];
};

/**
 * 用宿主扩展加载器加载真 gate 文件；失败 → fail-closed WorkflowError。
 * `cwd` 仅作加载上下文（临时 agentDir 与之分离）。
 */
export async function assertPolicyGateLoadedByHostLoader(options?: {
  cwd?: string;
  gatePath?: string;
}): Promise<LoaderProbeResult> {
  const gatePath = resolve(options?.gatePath ?? resolvePolicyGateExtensionPath());
  const cwd = options?.cwd ?? process.cwd();
  const agentDir = mkdtempSync(join(tmpdir(), "dw-gate-loader-"));
  try {
    const result = await discoverAndLoadExtensions([gatePath], cwd, agentDir);
    if (result.errors?.length) {
      const detail = result.errors.map((e) => `${e.path}: ${e.error}`).join("; ");
      throw new WorkflowError(
        `provable dispatch: host loader failed to load policy-gate (${detail})`,
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    const match = result.extensions.find((ext) => {
      try {
        return resolve(ext.resolvedPath || ext.path) === gatePath;
      } catch {
        return false;
      }
    });
    if (!match) {
      throw new WorkflowError(
        "provable dispatch: host loader did not return policy-gate extension (fail-closed)",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    const handlerEvents = [...match.handlers.keys()];
    if (!handlerEvents.includes("tool_call")) {
      throw new WorkflowError(
        "provable dispatch: policy-gate loaded but tool_call handler missing (fail-closed)",
        WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
        { recoverable: false },
      );
    }
    return {
      gatePath,
      resolvedPath: resolve(match.resolvedPath || match.path),
      handlerEvents,
    };
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}
