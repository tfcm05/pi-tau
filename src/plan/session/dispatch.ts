/**
 * 批准后的唯一执行入口：materialize → capsule → saved → WorkflowManager。
 * turn（交互批准）与 /plan approve（斜杠）共用，避免两套分发语义。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { createWebTools } from "../../workflow/patterns/research/index.js";
import { materializePlan as materializePlanDefault, type PlanArtefact } from "../artefact/index.js";
import { capsulesDir, writeCapsule, assertCapsulePresent } from "../../policy/index.js";
import type { PlanSessionState } from "./persist.js";
import { PLAN_HEADLESS_AUTO_DISPATCH_ENV, resolveHeadlessDispatchChoice } from "./headless.js";

/** @internal 测试可替换 materialize；生产默认真实现。 */
export const __dispatchTestHooks = {
  materializePlan: materializePlanDefault,
};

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

export interface StartPlanDispatchOptions {
  /** 无 UI 自动批准时必须为 headless-auto。 */
  issuer?: "user-approve" | "headless-auto" | "yolo-auto" | "cascade";
  /** 测试可注入；缺省 process.env 判定。 */
  headless?: boolean;
  /** 成功通知文案：approve（缺省，批准分发）或 rerun（`/workflows run` 重跑已批准版）。 */
  notice?: "approve" | "rerun";
}

/**
 * 物化并启动。成功返回 runId；失败已 notify，返回 undefined。
 * Headless 缺 capsule → 拒绝（不裸奔）。
 */
export async function startPlanDispatch(
  deps: PlanDispatchDeps,
  ctx: Pick<ExtensionContext, "ui">,
  session: PlanSessionState,
  doc: PlanArtefact,
  options: StartPlanDispatchOptions = {},
): Promise<string | undefined> {
  const storage = deps.getStorage();
  if (!storage) {
    ctx.ui.notify("无法分发：未配置 saved 工作流存储。", "error");
    return undefined;
  }


  let pack;
  try {
    pack = __dispatchTestHooks.materializePlan(doc, {
      projectRoot: deps.getCwd(),
      issuer: options.issuer ?? "user-approve",
    });
  } catch (error) {
    ctx.ui.notify(`物化计划失败：${error instanceof Error ? error.message : error}`, "error");
    return undefined;
  }

  // 可证明路径必须带完整 capsule
  try {
    assertCapsulePresent(pack.capsule, "materialize");
    if (!pack.capsule.policies.length) {
      throw new Error("capsule.policies empty");
    }
  } catch (error) {
    ctx.ui.notify(
      `分发拒绝：缺少 DispatchCapsule（${error instanceof Error ? error.message : error}）。`,
      "error",
    );
    return undefined;
  }

  // headless 自动分发与 Gate 同契约：无 capsule 已在上方拒；此处再钉 issuer
  const headlessAuto =
    options.headless === true ||
    (options.headless !== false && resolveHeadlessDispatchChoice() === "dispatch");
  if (headlessAuto && !pack.capsule) {
    ctx.ui.notify(
      `无 UI 分发拒绝：需要 DispatchCapsule（请检查 materialize；${PLAN_HEADLESS_AUTO_DISPATCH_ENV}）。`,
      "error",
    );
    return undefined;
  }

  try {
    writeCapsule(capsulesDir(), pack.capsule);
  } catch (error) {
    ctx.ui.notify(
      `写入 capsule 失败：${error instanceof Error ? error.message : error}`,
      "error",
    );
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
  if (pack.costBudget != null) exec.costBudget = pack.costBudget;
  if (pack.maxAgents != null) exec.maxAgents = pack.maxAgents;
  if (pack.toolset === "web-research") {
    exec.toolset = "web-research";
    exec.tools = [...createCodingTools(deps.getCwd()), ...createWebTools()];
  }
  // 把完整 capsule 挂进运行选项（args 仅指针）；execute 侧解析
  exec.capsule = pack.capsule;

  try {
    const { runId } = deps.getManager().startInBackground(pack.script, pack.args, exec);
    session.activeRunId = runId;
    session.savedName = pack.savedName;
    session.round += 1;
    bindArtefactToSession(session, doc);
    deps.persistSession();
    const cards = pack.capsule.policies.length;
    const chain = `${pack.workflowScriptPath} → capsule ${pack.capsule.capsuleId.slice(0, 8)}…（${cards} 张策略卡）→ saved「${pack.savedName}」→ 运行 ${runId}`;
    const ref = `${pack.planRef.planId}@${pack.planRef.rev}`;
    ctx.ui.notify(
      options.notice === "rerun"
        ? `重跑已批准 ${ref} → ${chain}。`
        : `已批准 ${ref} → ${chain}（第 ${session.round} 轮）。`,
      "info",
    );
    return runId;
  } catch (error) {
    ctx.ui.notify(`分发启动失败：${error instanceof Error ? error.message : error}`, "error");
    return undefined;
  }
}
