/** 导航条目身份辅助函数。 */

import { savedWorkflowRevision, type SavedWorkflow } from "../../infra/persistence/saved.js";
import type { ItemIdentity } from "./types.js";

export function savedIdentity(workflow: SavedWorkflow): Extract<ItemIdentity, { kind: "saved" }> {
  return {
    kind: "saved",
    path: workflow.path,
    source: workflow.source,
    name: workflow.name,
    revision: savedWorkflowRevision(workflow),
  };
}

export function sameIdentity(a: ItemIdentity | undefined, b: ItemIdentity | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "run" && b.kind === "run") return a.runId === b.runId;
  const left = a as Extract<ItemIdentity, { kind: "saved" }>;
  const right = b as Extract<ItemIdentity, { kind: "saved" }>;
  return (
    left.path === right.path &&
    left.source === right.source &&
    left.name === right.name &&
    left.revision === right.revision
  );
}
