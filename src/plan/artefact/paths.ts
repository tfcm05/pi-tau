/**
 * 规划产物路径（硬切子目录）：
 * `.pi/plans/<planId>/plan.md` + `workflow.js`（+ 可选 todos.json）。
 * 平铺 `<id>.md` / `<id>.workflow.js` 拒载。
 */

const PLAN_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;

/** 与 slugify 同字符集：保留字母数字（含 Unicode），其余变 `-`。 */
export function sanitizePlanId(planId: string): string {
  const safe = planId
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return safe || "untitled";
}

export function planDirRelativePath(planId: string): string {
  return `.pi/plans/${sanitizePlanId(planId)}`;
}

export function planRelativePath(planId: string): string {
  return `${planDirRelativePath(planId)}/plan.md`;
}

export function workflowScriptRelativePath(planId: string): string {
  return `${planDirRelativePath(planId)}/workflow.js`;
}

/** 旧平铺：`.pi/plans/<id>.md`（非子目录 `.../<id>/plan.md`）。 */
export function isFlatLegacyPlanPath(path: string): boolean {
  const p = path.split("\\").join("/").replace(/^\.\//, "");
  return /^(?:\.\/)?\.pi\/plans\/[^/]+\.md$/.test(p);
}

/** 是否为规范子目录 plan.md。 */
export function isSubdirPlanPath(path: string): boolean {
  const p = path.split("\\").join("/");
  return /(?:^|\/)\.pi\/plans\/[^/]+\/plan\.md$/.test(p);
}

/** 从相对路径解析 planId（仅子目录）。 */
export function planIdFromSubdirPath(path: string): string | undefined {
  const p = path.split("\\").join("/");
  const m = p.match(/(?:^|\/)\.pi\/plans\/([^/]+)\/plan\.md$/);
  return m?.[1];
}

export function flatPlanMigrateMessage(planIdHint?: string): string {
  const id = planIdHint && PLAN_ID_RE.test(planIdHint) ? planIdHint : "<planId>";
  return `请改用 .pi/plans/${id}/plan.md（及同目录 workflow.js）；删旧平铺或新开 /plan。`;
}

/** 旧平铺 workflow：`.pi/plans/<id>.workflow.js`。 */
export function isFlatLegacyWorkflowPath(path: string): boolean {
  const p = path.split("\\").join("/");
  return /(?:^|\/)\.pi\/plans\/[^/]+\.workflow\.js$/.test(p);
}
