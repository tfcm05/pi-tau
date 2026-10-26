/**
 * policy-gate 扩展路径与 capsules 目录。
 * Gate 身份只用规范绝对路径相等——禁止子串匹配（防 evil-policy-gate.js）。
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { workflowProjectPaths } from "../infra/persistence/paths.js";

/** 包根（src/sealed-tool-policy → ../..；dist/policy-gate.js → ..）。 */
function packageRootFromHere(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  if (here.endsWith(`${join("dist")}`) || here.endsWith("/dist") || here.endsWith("\\dist")) {
    return dirname(here);
  }
  // 历史目录名 src/policy 与现名 sealed-tool-policy 同等对待
  const underSrcPolicy =
    here.includes(`${join("src", "sealed-tool-policy")}`) ||
    here.endsWith("/src/sealed-tool-policy") ||
    here.endsWith("\\src\\sealed-tool-policy") ||
    here.includes(`${join("src", "policy")}`) ||
    here.endsWith("/src/policy") ||
    here.endsWith("\\src\\policy");
  if (underSrcPolicy) {
    return join(here, "..", "..");
  }
  return join(here, "..");
}

/**
 * 子代理加载的 policy-gate 入口。
 * 优先 dist（发布/构建后）；开发时回落 extensions/ 薄加载器。
 */
export function resolvePolicyGateExtensionPath(): string {
  const root = packageRootFromHere();
  const candidates = [
    join(root, "extensions", "policy-gate.ts"),
    join(root, "extensions", "policy-gate.js"),
    join(root, "dist", "policy-gate.js"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return resolve(c);
  }
  return resolve(join(root, "extensions", "policy-gate.ts"));
}

/** 项目键下的 capsules 目录。旧的全局 `~/.pi/workflows/capsules` 不再读。 */
export function capsulesDir(cwd: string): string {
  return workflowProjectPaths(cwd).capsulesDir;
}

/** 规范绝对路径后相等才算同一 gate。 */
export function isPolicyGatePath(candidate: string, gatePath: string = resolvePolicyGateExtensionPath()): boolean {
  try {
    return resolve(candidate) === resolve(gatePath);
  } catch {
    return false;
  }
}

export function pathsIncludePolicyGate(
  paths: string[] | undefined,
  gatePath: string = resolvePolicyGateExtensionPath(),
): boolean {
  const gate = resolve(gatePath);
  return (paths ?? []).some((p) => {
    try {
      return resolve(p) === gate;
    } catch {
      return false;
    }
  });
}

/**
 * 确保真 gate 在列表中（绝对路径相等）。
 * 假 `*policy-gate*` 路径不会挡住注入。
 */
export function ensurePolicyGateOnPaths(paths: string[] | undefined): string[] {
  const gate = resolvePolicyGateExtensionPath();
  const list = [...(paths ?? [])];
  if (!pathsIncludePolicyGate(list, gate)) {
    list.unshift(gate);
  }
  return list;
}
