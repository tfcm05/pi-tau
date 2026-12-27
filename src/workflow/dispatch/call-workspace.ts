/**
 * 一次受管调用的工作区（workflow 侧）：当前会话沙箱策略解析出的目录边界 +
 * 策略声明的档位 + worktree 设置声明的强制项 + 调用身份摘要。
 *
 * 路径与根的翻译在 `sandbox/workspace.ts`（底层，不认识规则组与 worktree）；这里
 * 只做上层组合：调用方传入当前会话的沙箱策略快照，再调用 worktree 自己的设置接口，
 * 把结果与目录事实哈希成调用身份。这里不定义、不保存、不校验这些底层设置。
 */

import { sha256Json } from "../infra/runtime/hash.js";
import { boundaryError } from "../infra/runtime/tool-backend.js";
import { SandboxError } from "../../sandbox/errors.js";
import {
  defaultSandboxPolicy,
  type SandboxBashMode,
  type SandboxNetMode,
  type SandboxPolicy,
} from "../../sandbox/session-policy.js";
import { resolveWorkspaceBoundary } from "../../sandbox/workspace.js";
import type { ActiveToolSandboxMode, SandboxBoundary } from "../../sandbox/tool-sandbox.js";
import { loadWorktreeSettings } from "../../worktree/settings/index.js";

export interface CallWorkspace {
  /** 子代理的 cwd（realpath）。 */
  cwd: string;
  /** 工作区根（项目根，或拥有的 worktree）。 */
  root: string;
  /** 资源身份摘要：路径/设备/inode 变化就不同。 */
  identity: string;
  /** 交给沙箱的边界（根已翻译进工作区）。 */
  sandbox: SandboxBoundary;
  /** 脚本请求采用沙箱时实际使用的后端；策略里的 off 在采用时落到受限子进程。 */
  sandboxMode: ActiveToolSandboxMode;
  /** 脚本请求采用沙箱时的 container 镜像（未写时由 Runner 回落环境/默认）。 */
  sandboxImage?: string;
  /** 联网档位（决定 web 类工具是否可用）。 */
  net: SandboxNetMode;
  /** bash 档位（决定 shell 是否可用）。 */
  bash: SandboxBashMode;
  worktreeRequired: boolean;
}

/**
 * 解析这次调用的工作区边界。沙箱档位来自传入的当前会话策略快照（缺省为紧默认），
 * 不落盘、不读设置文件；worktree 设置仍按项目读取并在每次调用重新解析。
 * `ownedWorktree` 只来自 worktree 分配器，绝不由脚本文本给出。
 */
export function resolveCallWorkspace(
  projectRoot: string,
  cwd: string,
  ownedWorktree?: string,
  sandboxPolicy: SandboxPolicy = defaultSandboxPolicy(),
): CallWorkspace {
  const worktreeSettings = loadWorktreeSettings(projectRoot);
  if (worktreeSettings.required && !ownedWorktree) {
    throw boundaryError("boundary requires an owned Git worktree");
  }
  let resolved;
  try {
    resolved = resolveWorkspaceBoundary(
      {
        readRootExtra: sandboxPolicy.readRootExtra,
        writeRootExtra: sandboxPolicy.writeRootExtra,
      },
      projectRoot,
      cwd,
      ownedWorktree,
    );
  } catch (error) {
    if (error instanceof SandboxError) throw boundaryError(error.message);
    throw error;
  }
  return {
    cwd: resolved.cwd,
    root: resolved.root,
    identity: sha256Json(resolved.identityInput),
    sandbox: resolved.sandbox,
    sandboxMode: sandboxPolicy.mode === "off" ? "subprocess" : sandboxPolicy.mode,
    ...(sandboxPolicy.image !== undefined ? { sandboxImage: sandboxPolicy.image } : {}),
    net: sandboxPolicy.net,
    bash: sandboxPolicy.bash,
    worktreeRequired: worktreeSettings.required,
  };
}

/**
 * 一次调用实际生效的工作区边界身份：目录事实 + worktree 强制项 + 采用沙箱时的
 * 全部档位。用于运行期 checkCurrent 与 replay 摘要，不再遗漏 net/bash/worktree.required。
 */
export function callWorkspaceIdentity(workspace: CallWorkspace, wantsSandbox: boolean): string {
  return sha256Json([
    "call-workspace/v2",
    workspace.identity,
    workspace.worktreeRequired,
    wantsSandbox ? {
      mode: workspace.sandboxMode,
      image: workspace.sandboxImage ?? null,
      net: workspace.net,
      bash: workspace.bash,
    } : null,
  ]);
}
