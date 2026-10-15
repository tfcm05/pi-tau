/**
 * policy-gate 扩展路径与 capsules 目录。
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { workflowHomeDir } from "../infra/persistence/paths.js";

/** 包根（src/policy → ../..；dist/policy-gate.js → ..）。 */
function packageRootFromHere(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/policy → repo root; dist → repo root
  if (here.endsWith(`${join("dist")}`) || here.endsWith("/dist") || here.endsWith("\\dist")) {
    return dirname(here);
  }
  if (here.includes(`${join("src", "policy")}`) || here.endsWith("/src/policy") || here.endsWith("\\src\\policy")) {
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
    if (existsSync(c)) return c;
  }
  // 仍返回约定路径，让 assertGateExtensionConfigured 报缺失
  return join(root, "extensions", "policy-gate.ts");
}

export function capsulesDir(): string {
  return join(workflowHomeDir(), "capsules");
}

export function ensurePolicyGateOnPaths(paths: string[] | undefined): string[] {
  const gate = resolvePolicyGateExtensionPath();
  const list = [...(paths ?? [])];
  if (!list.some((p) => p === gate || p.includes("policy-gate"))) {
    list.unshift(gate);
  }
  return list;
}
