/**
 * 批准后的唯一执行入口：materialize → saved → WorkflowManager。
 * turn（交互批准）与 /plan approve（斜杠）共用，避免两套分发语义。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { createWebTools } from "../../workflow/patterns/research/index.js";
import { materializePlan, type PlanArtefact } from "../artefact/index.js";
import type { PlanSessionState } from "./persist.js";

export interface PlanDispatchDeps {
  getManager(): WorkflowManager;
  getCwd(): string;
  getStorage(): WorkflowStorage | undefined;
  persistSession(): void;
}

export function bindArtefactToSession(session: PlanSessionState, doc: PlanArtefact): void {
  session.planId = doc.planId;
  session.planPath = doc.path;
  session.planRev = doc.rev;
}

/**
 * 物化并启动。成功返回 runId；失败已 notify，返回 undefined。
 */
export async function startPlanDispatch(
  deps: PlanDispatchDeps,
  ctx: Pick<ExtensionContext, "ui">,
  session: PlanSessionState,
  doc: PlanArtefact,
): Promise<string | undefined> {
  const storage = deps.getStorage();
  if (!storage) {
    ctx.ui.notify("无法分发：未配置 saved 工作流存储。", "error");
    return undefined;
  }

  let pack;
  try {
    pack = materializePlan(doc);
  } catch (error) {
    ctx.ui.notify(`物化计划失败：${error instanceof Error ? error.message : error}`, "error");
    return undefined;
  }

  try {
    storage.save({
      name: pack.savedName,
      description: pack.description,
      script: pack.script,
    });
  } catch (error) {
    ctx.ui.notify(
      `写入 saved「${pack.savedName}」失败：${error instanceof Error ? error.message : error}`,
      "error",
    );
    return undefined;
  }

  const exec: Parameters<WorkflowManager["startInBackground"]>[2] = {};
  if (pack.tokenBudget != null) exec.tokenBudget = pack.tokenBudget;
  if (pack.maxAgents != null) exec.maxAgents = pack.maxAgents;
  if (pack.toolset === "web-research") {
    exec.toolset = "web-research";
    exec.tools = [...createCodingTools(deps.getCwd()), ...createWebTools()];
  }

  try {
    const { runId } = deps.getManager().startInBackground(pack.script, pack.args, exec);
    session.activeRunId = runId;
    session.savedName = pack.savedName;
    session.round += 1;
    bindArtefactToSession(session, doc);
    deps.persistSession();
    ctx.ui.notify(
      `已批准 ${pack.planRef.planId}@${pack.planRef.rev} → saved「${pack.savedName}」→ 运行 ${runId}（第 ${session.round} 轮）。结果回传后继续规划；全部完成输出 [PLAN COMPLETE]，或 /plan exit。失败可用「重跑上一轮」或 /workflows resume。`,
      "info",
    );
    return runId;
  } catch (error) {
    ctx.ui.notify(`分发启动失败：${error instanceof Error ? error.message : error}`, "error");
    return undefined;
  }
}
