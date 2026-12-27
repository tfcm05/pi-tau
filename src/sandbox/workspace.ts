/**
 * 一次受管调用的工作区边界：它在哪个目录、能读写哪些根。
 *
 * 这里的输入只有一份**参数**（当前会话沙箱策略声明的额外读写根），没有裁决——边界是
 * 「它跑在什么里」，不是「它被允许做什么」。谁被允许调用由上层决定；沙箱按这里
 * 给出的根约束执行体。沙箱不知道 worktree：上层可以传入另一个已选中的工作区根，
 * 项目子树会被翻译进该根（绝不放大）。
 *
 * readRoot 的 realpath 必须落在选中的树里（防 checkout 里的符号链接把人带出去）。
 */

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SandboxError } from "./errors.js";
import type { SandboxBoundary } from "./tool-sandbox.js";

/** 当前会话沙箱策略声明的边界参数（未配置时上层给紧默认）。 */
export interface WorkspaceBoundaryDeclaration {
  readRootExtra: string[];
  writeRootExtra: string[];
}

/** 解析时读到的目录事实：路径与设备/inode（调用身份摘要用）。 */
export interface WorkspaceDirectory {
  path: string;
  dev: string;
  ino: string;
}

export interface WorkspaceBoundary {
  /** 受管调用的 cwd（realpath）。 */
  cwd: string;
  /** 工作区根（项目根，或上层选中的其他工作区根）。 */
  root: string;
  /** 交给沙箱的边界（根已翻译进工作区）。 */
  sandbox: SandboxBoundary;
  /** 身份摘要的原料：目录换了（路径/设备/inode）就不同。由依赖代际的上层自行哈希。 */
  identityInput: {
    project: WorkspaceDirectory;
    workspace: WorkspaceDirectory;
    working: WorkspaceDirectory;
    resources: WorkspaceDirectory[];
  };
}

function contains(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function directory(path: string): WorkspaceDirectory {
  const cwd = realpathSync(path);
  const st = statSync(cwd, { bigint: true });
  if (!st.isDirectory()) throw new SandboxError(`not a directory: ${path}`);
  return { path: cwd, dev: String(st.dev), ino: String(st.ino) };
}

/**
 * 解析这次调用的工作区边界。`workspaceRoot` 可由上层传入一个已选中的工作区根
 * （例如隔离工作树）；不传则使用项目根。沙箱本身不认识 worktree。
 */
export function resolveWorkspaceBoundary(
  declaration: WorkspaceBoundaryDeclaration,
  projectRoot: string,
  cwd: string,
  workspaceRoot?: string,
): WorkspaceBoundary {
  const project = directory(projectRoot);
  const workspace = workspaceRoot === undefined ? project : directory(workspaceRoot);
  const working = directory(cwd);
  if (!contains(workspace.path, working.path)) throw new SandboxError("cwd is outside the selected workspace");

  // 项目根本身总是可读写；额外根按声明展开。
  const roots = (paths: string[]) => paths.map((path) => directory(resolve(project.path, path)).path);
  const read = [project.path, ...roots(declaration.readRootExtra)];
  const write = [project.path, ...roots(declaration.writeRootExtra)];

  // 项目子树被翻译进已选中的工作区根，绝不给出更宽的范围。
  const translate = (path: string) =>
    contains(project.path, path) ? resolve(workspace.path, relative(project.path, path)) : path;
  const readRoot = read.map(translate);
  const writeRoot = write.filter((path) => contains(project.path, path)).map(translate);

  if (!readRoot.some((root) => contains(root, working.path))) throw new SandboxError("cwd is outside the boundary read roots");
  if (writeRoot.some((root) => !contains(workspace.path, directory(root).path))) {
    throw new SandboxError("write root resolves outside the selected workspace");
  }
  const resources = [...readRoot, ...writeRoot].map(directory);
  // 翻译过的 read root 不得经 checkout 里的符号链接又跑出选中的树。
  if (readRoot.some((root, i) => contains(workspace.path, root) && !contains(workspace.path, resources[i]!.path))) {
    throw new SandboxError("read root resolves outside the selected workspace");
  }
  return {
    cwd: working.path,
    root: workspace.path,
    sandbox: { cwd: working.path, readRoot, writeRoot },
    identityInput: { project, workspace, working, resources },
  };
}
