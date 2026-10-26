/**
 * `/workflows` 斜杠命令：执行与运维层——列出、查看和控制已有 workflow 运行；
 * save / 按名跑走 saved 路径；`run <planId[@rev]>` 重跑已批准的 plan 脚本。
 * 新开编排请用 `/plan`（不提供内联开跑旁路）。
 * 与扩展里唯一的 WorkflowManager 共用。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fmtFull, fmtTokenSegment, planRefLabel, renderWorkflowText, tokenFigures } from "../../ui/display/index.js";
import { recomputeWorkflowSnapshot, type WorkflowSnapshot } from "../../infra/runtime/snapshot.js";
import { runSummary, type PersistedRunState } from "../../infra/persistence/run.js";
import { createSavedCommands, registerSavedWorkflow } from "./saved.js";
import type { WorkflowManager } from "../../manager/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";
import { openWorkflowNavigator } from "../../ui/navigator/index.js";
import { FINAL_EVENTS, PROGRESS_EVENTS } from "../../workflow/events.js";
import {
  deliverRunSignal,
  isSignalableStatus,
  normalizeSignalPayload,
} from "../../workflow/signal.js";
import { confirmAndForceLiveFrom } from "../../ui/navigator/force-live-confirm.js";
import {
  ABORTED_RERUN_NOTIFY,
  formatFailSummaryLine,
  resolveFailedForceLiveTarget,
  rerunFromFailedGate,
} from "../../ui/navigator/fail-target.js";
import { listDockerSandboxContainers, pruneDockerSandboxContainers } from "../../sealed-tool-policy/docker-diagnose.js";
import { findOrphanCapsuleIds } from "../../sealed-tool-policy/capsule.js";
import { capsulesDir } from "../../sealed-tool-policy/paths.js";
import { parseRunRef, resolveApprovedPlan } from "../../plan/artefact/index.js";
import { startPlanDispatch } from "../../plan/session/dispatch.js";

const STATUS_ICON: Record<string, string> = {
  pending: "·",
  running: "◆",
  paused: "⏸",
  completed: "✓",
  failed: "✗",
  aborted: "⊘",
};

const USAGE =
  "用法：/workflows [list] | status <id> | watch <id> | stop <id> | pause <id> | resume <id> | rerun <id> <callId|checkpoint:<id>> | rerun-failed <id> | reset-checkpoint <id> <checkpointId> | signal <id> <name> [json] | rm <id> | save <name> [runId] | run <planId[@rev]> | docker-sandboxes [prune] | capsules";


function summarizeRun(run: PersistedRunState): string {
  const icon = STATUS_ICON[run.status] ?? "?";
  // 头部摘要：列表行不为计数去还原完整历史。
  const summary = runSummary(run);
  const segment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  const tokens = segment ? ` · ${segment}` : "";
  return `${icon} ${run.runId}  ${run.workflowName} [${run.status}] ${summary.done}/${summary.total} 个 agent${tokens}${planRefLabel(run.args)}`;
}

function oneLineProgress(snapshot: WorkflowSnapshot): string {
  const total = snapshot.agents.length;
  const done = snapshot.agents.filter((a) => a.status === "done").length;
  const running = snapshot.agents.filter((a) => a.status === "running").length;
  const errs = snapshot.agents.filter((a) => a.status === "error").length;
  const phase = snapshot.currentPhase ? ` · ${snapshot.currentPhase}` : "";
  return `◆ ${snapshot.name}：${done}/${total} 完成${running ? `，${running} 运行中` : ""}${
    errs ? `，${errs} 错误` : ""
  }${phase}`;
}

/**
 * 订阅该次运行的事件，把实时进度打到状态栏，结束时打印最终快照。
 * 非阻塞：仍在跑且已开始观察时返回 true，否则 false。
 * 结束后摘掉监听器，避免泄漏。
 */
function watchRun(manager: WorkflowManager, pi: ExtensionAPI, ctx: ExtensionCommandContext, id: string): boolean {
  const active = manager.getRun(id);
  if (active?.status !== "running") return false;

  const key = `wf:${id}`;
  const update = () => {
    const run = manager.getRun(id);
    if (run) ctx.ui.setStatus(key, oneLineProgress(run.snapshot));
  };
  const onEvent = (e: { runId?: string }) => {
    if (!e || e.runId === id) update();
  };
  let settled = false;
  const progressEvents = PROGRESS_EVENTS;
  const finalEvents = FINAL_EVENTS;
  const finish = (e: { runId?: string }) => {
    if (e && e.runId !== id) return;
    if (settled) return;
    settled = true;
    for (const ev of progressEvents) manager.off(ev, onEvent);
    for (const ev of finalEvents) manager.off(ev, finish);
    // 监听器已经摘完了；此后 UI/ctx 的任何失败都不可行动——一次陈旧的 setStatus
    // 或者已销毁的 ctx 不得把收尾变成异常。
    try {
      ctx.ui.setStatus(key, undefined);
      const run = manager.getRun(id);
      if (run) {
        pi.sendMessage({
          customType: "workflows",
          content: renderWorkflowText(recomputeWorkflowSnapshot(run.snapshot), run.status),
          display: true,
        });
      }
    } catch {
      // 忽略：收尾失败没有可做的事，抛出去只会掩盖真正的原因。
    }
  };
  for (const ev of progressEvents) manager.on(ev, onEvent);
  for (const ev of finalEvents) manager.on(ev, finish);
  update();
  return true;
}

function renderPersistedStatus(run: PersistedRunState): string {
  const lines = [`${STATUS_ICON[run.status] ?? "?"} ${run.workflowName}（${run.runId}）：${run.status}`];
  const plan = planRefLabel(run.args);
  if (plan) lines.push(`  来自计划：${plan.replace(/^ · plan /, "")}`);
  if (run.currentPhase) lines.push(`  阶段：${run.currentPhase}`);
  for (const agent of run.agents) {
    const icon =
      agent.status === "done" ? "✓" : agent.status === "error" ? "✗" : agent.status === "running" ? "◆" : "·";
    lines.push(`  ${icon} ${agent.label}`);
  }
  const tokenSegment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  if (tokenSegment) lines.push(`  token：${tokenSegment}`);
  if (run.durationMs) lines.push(`  耗时：${(run.durationMs / 1000).toFixed(1)}s`);
  return lines.join("\n");
}

export interface WorkflowCommandOptions {
  /** 已保存 workflow 存储，启用 `/workflows save`。 */
  storage?: WorkflowStorage;
  /** 扩展可能在 session_start 后替换存储时的实时存储访问器。 */
  getStorage?: () => WorkflowStorage | undefined;
  /** 通过 `save` 注册的已保存 workflow 的工作目录。 */
  cwd?: string;
  /** 实时 cwd 访问器。 */
  getCwd?: () => string;
  /** 实时管理器访问器，优先于闭包捕获的 manager。 */
  getManager?: () => WorkflowManager;
}

/** 针对共享管理器注册 `/workflows` 命令。幂等。 */
export function registerWorkflowCommands(
  pi: ExtensionAPI,
  manager: WorkflowManager | (() => WorkflowManager),
  opts: WorkflowCommandOptions = {},
): void {
  // 优先用 opts.getManager；否则第二个参数可以是 getter 或裸管理器，两种写法都认。
  const getManager = opts.getManager ?? (typeof manager === "function" ? manager : () => manager);
  const getCwd = () => opts.getCwd?.() ?? opts.cwd ?? process.cwd();
  const getStorage = () => opts.getStorage?.() ?? opts.storage;
  try {
    const taken = (pi.getCommands?.() ?? []).some((c: { name: string }) => c.name === "workflows");
    if (taken) return;
  } catch {
    // 某些宿主可能没有 getCommands，回退并尝试注册。
  }

  pi.registerCommand("workflows", {
    description:
      "执行与运维层：无参数打开导航器。管控已有 run（status/stop/pause/resume/rerun/rerun-failed/reset-checkpoint/signal/rm）。save 入库。run <planId[@rev]> 重跑已批准的 plan 脚本。按名跑见 saved 斜杠。新开编排请用 /plan。docker-sandboxes [prune] | capsules",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const manager = getManager();
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();
      const id = parts[1];
      const print = (text: string) => pi.sendMessage({ customType: "workflows", content: text, display: true });

      switch (sub) {
        case "ui":
        case "list": {
          // 导航器**只在 TUI** 打开：它是 ui.custom() 组件，在 RPC 宿主里是
          // no-op，即使那里 ctx.hasUI 为真（对话框与通知走 RPC 扩展 UI 协议，
          // 自定义组件不走）。其余情形——包括显式 `list`——一律给纯文本运行列表。
          const wantsNavigator = sub !== "list" || parts.length === 0;
          if (wantsNavigator && ctx.mode === "tui") {
            await openWorkflowNavigator(pi, manager, ctx.ui, {
              storage: getStorage(),
              cwd: getCwd(),
              getStorage,
              getCwd,
              getManager,
              savedCommands: createSavedCommands({ pi, getCwd, getManager, getStorage }),
            });
            return;
          }
          const runs = manager.listRuns();
          if (!runs.length) {
            await print("还没有 workflow 运行。请用 /plan 编写并批准后分发（已批准的可 /workflows run <planId>），或先 /workflows save 再按名启动。也可用已有 saved 斜杠或 /deep-research。");
            return;
          }
          await print(["workflow 运行：", ...runs.map(summarizeRun), "", USAGE].join("\n"));
          return;
        }
        case "watch":
        case "status": {
          if (!id) {
            ctx.ui.notify(USAGE, "warning");
            return;
          }
          // 运行中的运行把实时进度流式显示到状态栏，完成时打印最终快照——无需再次执行命令。
          if (watchRun(manager, pi, ctx, id)) {
            ctx.ui.notify(
              ctx.mode === "tui"
                ? `正在观察 ${id}，进度实时显示在状态栏，完成后打印结果。`
                : `正在观察 ${id}，最终状态在完成时会打印到这里。`,
              "info",
            );
            return;
          }
          const live = manager.getSnapshot(id);
          if (live) {
            const status = manager.getRun(id)?.status ?? "running";
            await print(renderWorkflowText(recomputeWorkflowSnapshot(live), status));
            return;
          }
          const run = manager.listRuns().find((r) => r.runId === id);
          if (!run) {
            ctx.ui.notify(`不存在 workflow 运行 "${id}"`, "error");
            return;
          }
          await print(renderPersistedStatus(run));
          return;
        }
        case "stop": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          ctx.ui.notify(
            manager.stop(id) ? `已停止 ${id}` : `无法停止 ${id}（未在运行）`,
            manager.getRun(id) ? "info" : "warning",
          );
          return;
        }
        case "pause": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          ctx.ui.notify(manager.pause(id) ? `已暂停 ${id}` : `无法暂停 ${id}（未在运行）`, "info");
          return;
        }
        case "resume": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          const uiConfirm =
            ctx.hasUI && ctx.ui?.confirm
              ? async (message: string) => Boolean(await ctx.ui.confirm!("Script revision", message))
              : undefined;
          try {
            const ok = await manager.resume(id, { confirm: uiConfirm });
            ctx.ui.notify(ok ? `已恢复 ${id}` : `暂无法恢复 ${id}`, ok ? "info" : "warning");
          } catch (error) {
            ctx.ui.notify(`恢复失败：${error instanceof Error ? error.message : error}`, "error");
          }
          return;
        }
        case "rerun": {
          if (!id || !parts[2]) {
            return ctx.ui.notify(
              "用法：/workflows rerun <runId> <callId> 或 /workflows rerun <runId> checkpoint:<id>",
              "warning",
            );
          }
          const target = parts[2]!;
          const forceLiveFrom = target.startsWith("checkpoint:")
            ? { checkpointId: target.slice("checkpoint:".length) }
            : { callId: target };
          if (
            "checkpointId" in forceLiveFrom &&
            (!forceLiveFrom.checkpointId || forceLiveFrom.checkpointId.length === 0)
          ) {
            return ctx.ui.notify("checkpoint: 后需要非空 id（历史锚点，非 HITL attach）", "warning");
          }
          const uiConfirm =
            ctx.hasUI && ctx.ui?.confirm
              ? async (message: string) => Boolean(await ctx.ui.confirm!("从指定点重跑", message))
              : undefined;
          try {
            const ok = await manager.resume(id, { forceLiveFrom, confirm: uiConfirm });
            ctx.ui.notify(
              ok ? `已从指定点重跑 ${id}（强制 live，非 fork）` : `无法重跑 ${id}`,
              ok ? "info" : "warning",
            );
          } catch (error) {
            ctx.ui.notify(`重跑失败：${error instanceof Error ? error.message : error}`, "error");
          }
          return;
        }
        case "rerun-failed": {
          if (!id) {
            return ctx.ui.notify("用法：/workflows rerun-failed <runId>", "warning");
          }
          const run = manager.listRuns().find((r) => r.runId === id);
          const live = manager.getRun(id);
          const status = live?.status ?? run?.status;
          const gate = rerunFromFailedGate(status);
          if (gate === "aborted") {
            ctx.ui.notify(ABORTED_RERUN_NOTIFY, "warning");
            return;
          }
          if (gate === "missing") {
            ctx.ui.notify(`不存在运行 ${id}`, "warning");
            return;
          }
          if (gate === "not-failed") {
            ctx.ui.notify(`当前状态 ${status} 不能从失败步重跑（仅 failed）`, "warning");
            return;
          }
          if (!run) {
            ctx.ui.notify(`不存在运行 ${id}`, "warning");
            return;
          }
          const liveAgents = live
            ? Array.isArray(live.snapshot.agents)
              ? live.snapshot.agents
              : []
            : undefined;
          const target = resolveFailedForceLiveTarget(
            {
              runId: run.runId,
              error: run.error,
              errorCode: run.errorCode,
              agents: run.agents,
            },
            liveAgents,
          );
          if (!target) {
            ctx.ui.notify(
              "无可重跑锚点（无带 callId 的失败步）。可用 /workflows rerun <id> <callId>",
              "warning",
            );
            return;
          }
          const result = await confirmAndForceLiveFrom(
            ctx.ui,
            (runId, opts) => manager.resume(runId, opts),
            {
              runId: id,
              callId: target.callId,
              title: "从失败步重跑",
              cost: run.tokenUsage?.cost,
              failSummary: formatFailSummaryLine(target),
              errorAgentCount: target.errorAgentCount,
            },
          );
          if (result.ok) {
            // confirmAndForceLiveFrom 已通知成功；这里只补 worktree 提示
            ctx.ui.notify("旧 worktree 可在导航器按 w 清理（不自动删）", "info");
          }
          return;
        }
        case "reset-checkpoint": {
          if (!id || !parts[2]) {
            return ctx.ui.notify("用法：/workflows reset-checkpoint <runId> <checkpointId> [--yes]", "warning");
          }
          const checkpointId = parts[2]!;
          const yes = parts.includes("--yes");
          if (!yes) {
            if (!(ctx.hasUI && typeof ctx.ui?.confirm === "function")) {
              ctx.ui.notify("无法确认清除人工闸（需确认框或 --yes）", "warning");
              return;
            }
          }
          const confirm = yes
            ? async () => true
            : async (title: string, message: string) => Boolean(await ctx.ui.confirm!(title, message));
          try {
            const ok = await manager.resetCheckpoint(id, checkpointId, { confirm });
            ctx.ui.notify(
              ok
                ? `已清除人工闸 ${checkpointId} · ${id}（保持 paused。请重新 attach 或自行 resume）`
                : "已取消清除人工闸",
              "info",
            );
          } catch (error) {
            ctx.ui.notify(`清除人工闸失败：${error instanceof Error ? error.message : error}`, "error");
          }
          return;
        }
        case "signal": {
          if (!id || !parts[2]) return ctx.ui.notify("用法：/workflows signal <runId> <name> [jsonPayload]", "warning");
          const run = manager.getRun(id) ?? manager.listRuns().find((r) => r.runId === id);
          if (!run) {
            ctx.ui.notify(`不存在运行 ${id}（未建 signal bus）`, "warning");
            return;
          }
          if (!isSignalableStatus(run.status)) {
            ctx.ui.notify(`无法 signal ${id}：状态为 ${run.status}（仅 running/paused）`, "warning");
            return;
          }
          const name = parts[2]!;
          let payload: unknown;
          const raw = parts.slice(3).join(" ").trim();
          if (raw) {
            try {
              payload = JSON.parse(raw);
            } catch {
              payload = raw;
            }
          }
          try {
            payload = normalizeSignalPayload(payload);
          } catch (error) {
            ctx.ui.notify(`signal 拒绝：${error instanceof Error ? error.message : error}`, "error");
            return;
          }
          const delivered = deliverRunSignal(id, name, payload);
          ctx.ui.notify(`已投递 signal "${delivered.name}" → ${id} @ ${delivered.at}（DW 进程内，非 Pi waitForEvent）`, "info");
          return;
        }
        case "rm": {
          if (manager.deleteRun(id)) {
            ctx.ui.notify(`已删除运行 ${id}`, "info");
            return;
          }
          // 区分租约拒绝与“没有这个运行”：运行可能存在、
          // 但被另一个活进程持锁（在别的会话里恢复/运行中）——此时报“不存在运行”
          // 是在说谎，那个进程还在烧 token。
          const known = manager.getRun(id) ?? manager.getPersistence?.().load(id);
          ctx.ui.notify(
            known ? `无法删除 ${id}：它正在另一个活动会话中运行` : `不存在运行 ${id}`,
            known ? "warning" : "info",
          );
          return;
        }
        case "save": {
          const name = id;
          if (!name) return ctx.ui.notify("用法：/workflows save <name> [runId]", "warning");
          const storage = getStorage();
          if (!storage) return ctx.ui.notify("无法保存（未配置存储）", "error");
          const runs = manager.listRuns();
          const runIdArg = parts[2];
          // 挑选指定名称的运行，否则选择最近仍带脚本的运行。
          const run = runIdArg ? runs.find((r) => r.runId === runIdArg) : runs.find((r) => r.script);
          if (!run?.script) {
            ctx.ui.notify(runIdArg ? `运行 ${runIdArg} 没有可保存的脚本` : "没有可保存的运行", "error");
            return;
          }
          let saved: ReturnType<WorkflowStorage["save"]>;
          try {
            saved = storage.save({
              name,
              description: run.workflowName,
              script: run.script,
            });
          } catch (error) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            return;
          }
          const registration = registerSavedWorkflow(
            pi,
            getCwd,
            saved,
            getManager,
            // 始终在调用时重新解析存储——不要闭包捕获本次 save 调用的实例，
            // 否则后续项目切换会让加载器指向源项目的存储。
            () => getStorage()?.load(name) != null,
            () => getStorage()?.load(name) ?? null,
          );
          // 把被拒绝的注册说出来：文件已经落盘了，但一个由宿主/其他扩展占用的
          // 名字永远不会变成斜杠命令——报「已保存」会静默误导。
          if (registration.ok) {
            ctx.ui.notify(`已保存 /${name}（来自 ${run.runId}）`, "info");
          } else {
            ctx.ui.notify(
              `已保存 "${name}" 到库里，但无法把它注册为斜杠命令：${registration.message}`,
              "warning",
            );
          }
          return;
        }

        case "run": {
          const ref = parseRunRef(id);
          if (!ref || parts.length > 2) {
            ctx.ui.notify("用法：/workflows run <planId[@rev]>（重跑已批准的 plan 脚本）", "warning");
            return;
          }
          const approved = resolveApprovedPlan(getCwd(), ref, capsulesDir(getCwd()));
          if (!approved.ok) {
            ctx.ui.notify(`拒绝运行：${approved.reason}`, "warning");
            return;
          }
          // 与批准分发同一条；issuer 沿用批准记录；把批准哈希钉进 pin，落成后再核一次。
          await startPlanDispatch(
            {
              getManager,
              getCwd,
              getStorage,
              persistSession: () => {
                /* 瞬时会话：不落 plan-session */
              },
            },
            ctx,
            {
              task: approved.doc.task || approved.doc.planId,
              cascade: false,
              round: 0,
              allowPermission: false,
              clarified: true,
              planId: approved.doc.planId,
              planPath: approved.doc.path,
              planRev: approved.doc.rev,
            },
            approved.doc,
            {
              // 写面仅 user-approve|headless-auto|auto-dispatch；旧 yolo-auto/cascade 再跑用 user-approve（禁止映射 headless）
              issuer:
                approved.capsule.issuer === "yolo-auto" || approved.capsule.issuer === "cascade"
                  ? "user-approve"
                  : approved.capsule.issuer === "headless-auto" ||
                      approved.capsule.issuer === "auto-dispatch"
                    ? approved.capsule.issuer
                    : "user-approve",
              notice: "rerun",
              pin: {
                contentSha256: approved.capsule.planRef.contentSha256,
                scriptSha256: approved.capsule.script.scriptSha256,
              },
            },
          );
          return;
        }

        case "docker-sandboxes": {
          // 默认只读；`prune` 须 ui.confirm，无 UI → fail-closed
          if (id === "prune") {
            if (typeof ctx.ui.confirm !== "function") {
              ctx.ui.notify("docker-sandboxes prune 需要可交互确认（无 UI 不删）", "warning");
              return;
            }
            const ok = Boolean(
              await ctx.ui.confirm(
                "清理 docker sandbox",
                "删除所有带 label=dw-tool-sandbox 的容器？不可恢复。",
              ),
            );
            if (!ok) {
              ctx.ui.notify("已取消 prune", "info");
              return;
            }
            const pruned = await pruneDockerSandboxContainers({ confirmed: true });
            if (!pruned.ok) {
              ctx.ui.notify(`prune 失败（${pruned.reason}）：${pruned.detail}`, "warning");
              return;
            }
            await print(
              [
                `已删除 ${pruned.removed.length} 个容器` +
                  (pruned.skipped.length ? ` · 跳过 ${pruned.skipped.length}` : ""),
                ...(pruned.removed.length ? ["已删：", ...pruned.removed.map((n) => `  ${n}`)] : []),
                ...(pruned.skipped.length ? ["跳过：", ...pruned.skipped.map((n) => `  ${n}`)] : []),
                pruned.detail && !pruned.removed.length ? pruned.detail : "",
              ]
                .filter(Boolean)
                .join("\n"),
            );
            return;
          }
          const result = await listDockerSandboxContainers();
          if (!result.ok) {
            const hint =
              result.reason === "docker-unavailable"
                ? "docker 不可用（未安装或无权访问 daemon）"
                : result.reason === "timeout"
                  ? "docker ps 超时"
                  : "docker ps 失败";
            ctx.ui.notify(`${hint}：${result.detail}`, "warning");
            return;
          }
          const header = result.empty
            ? "无带 label=dw-tool-sandbox 的容器（只读。清理：/workflows docker-sandboxes prune）"
            : "dw-tool-sandbox 容器（只读列表。清理：/workflows docker-sandboxes prune）：";
          await print([header, result.output].join("\n"));
          return;
        }


        case "capsules": {
          // 只读 orphan 发现；文案勿暗示可删
          const runs = manager.listRuns().slice(0, 300);
          const dir = capsulesDir(getCwd());
          const report = findOrphanCapsuleIds({ capsulesDir: dir, recentRuns: runs });
          const lines: string[] = [
            "Capsule 文件一览（只读。orphan = 近 300 条 run 的 args.capsuleId 未引用，不是可删。本命令无删除）",
            `目录：${dir}`,
            `合计 ${report.rows.length} · 未引用 ${report.orphans.length} · 损坏/无法解析 ${report.corrupt} · 近 300 已引用 ${report.referenced.size}`,
            "",
            "id	未引用	解析	bytes	mtime",
          ];
          for (const row of report.rows) {
            const orphan = report.orphans.includes(row.id) ? "yes" : "no";
            const when =
              row.mtimeMs != null ? new Date(row.mtimeMs).toISOString() : "-";
            lines.push(
              `${row.id}	${orphan}	${row.parseOk ? "ok" : "bad"}	${row.bytes ?? "-"}	${when}`,
            );
          }
          if (!report.rows.length) lines.push("(无 UUID.json 胶囊文件)");
          await print(lines.join("\n"));
          return;
        }

        default:
          ctx.ui.notify(`未知子命令 "${sub}"。${USAGE}`, "warning");
      }
    },
  });
}
