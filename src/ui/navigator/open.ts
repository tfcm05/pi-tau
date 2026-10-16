/** `/workflows` 导航器 TUI 外壳。 */

/**
 * 保存的 `/name` 命令的注册面。导航器只声明需要什么，由 commands 侧构造并注入，
 * 使呈现层不反向依赖命令注册实现。
 */
export interface SavedCommandsPort {
  /** 该名称能否用作 `/name` 命令（是否已被 Pi 或其他扩展占用）。 */
  availability(name: string): { ok: true } | { ok: false; message: string };
  /** 把已保存的 workflow 注册为命令（幂等）。 */
  register(workflow: SavedWorkflow): { ok: true } | { ok: false; message: string };
  /** 记录删除后释放该名称的命令所有权。 */
  unclaim(name: string): void;
}

import {
  type ExtensionAPI,
  type ExtensionUIContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, Focusable, OverlayAnchor, TUI } from "@earendil-works/pi-tui";
import { parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WorkflowManager } from "../../manager/index.js";
import { WORKFLOW_EVENT_NAMES } from "../../workflow/events.js";
import {
  isSafeSavedWorkflowName,
  type SavedWorkflow,
  type SavedWorkflowMutationResult,
  type WorkflowStorage,
} from "../../infra/persistence/saved.js";
import { savedIdentity, sameIdentity } from "./identity.js";
import { currentCount, keyToAction } from "./keys.js";
import { NavigatorModel } from "./model.js";
import {
  BOX_BORDER_LEFT,
  BOX_BORDER_OVERHEAD,
  BOX_BORDER_RIGHT,
  NavigatorTextRenderCache,
  renderNavigatorFrame,
} from "./render.js";
import { NavigatorState, type ConfirmKind } from "./state.js";
import type { ItemIdentity } from "./types.js";
import { confirmAndForceLiveFrom } from "./force-live-confirm.js";
import { openRunSidecarFile, openSealedPolicyFile, resolveSealedPolicyTaskKey } from "./file-pager.js";
import {
  ABORTED_RERUN_NOTIFY,
  formatFailSummaryLine,
  resolveFailedForceLiveTarget,
  resolveFailedForceLiveTargetForView,
  rerunFromFailedGate,
} from "./fail-target.js";
import { indexOfFailedTimelineTarget, timelineBodyOffset } from "./studio.js";

export interface NavigatorOptions {
  storage?: WorkflowStorage;
  /** 会话开始后扩展可能替换存储时的实时存储访问器。 */
  getStorage?: () => WorkflowStorage | undefined;
  cwd?: string;
  /** 实时 cwd 访问器。 */
  getCwd?: () => string;
  /**
   * 从导航器注册已保存的 `/name` 命令时使用的实时管理器访问器。
   * 优先于闭包捕获的 `manager` 参数，让保存走当前会话的管理器
   * （后台路径），而非陈旧的快照。
   */
  getManager?: () => WorkflowManager;
  /**
   * 保存的 `/name` 命令的注册面。省略时文件仍会落盘，但不触碰命令，
   * 并在界面上说明未同步。
   */
  savedCommands?: SavedCommandsPort;
  /** 浮层锚点位置："center"（默认）或 "right-center"（侧栏）。 */
  anchor?: OverlayAnchor;
}

/**
 * 以聚焦浮层打开交互式 `/workflows` 导航器。用户关闭时（顶层 esc 或 `q`）
 * 返回的 Promise 完成。
 */
export function openWorkflowNavigator(
  pi: ExtensionAPI,
  manager: WorkflowManager,
  ui: ExtensionUIContext,
  opts: NavigatorOptions = {},
): Promise<void> {
  const model = new NavigatorModel(
    manager,
    () => opts.getStorage?.() ?? opts.storage,
    () => opts.getCwd?.() ?? opts.cwd ?? process.cwd(),
  );
  const savedCommands: SavedCommandsPort = opts.savedCommands ?? {
    availability: () => ({ ok: true }),
    register: () => ({ ok: false, message: "未注入命令注册面，命令未同步。" }),
    unclaim: () => {},
  };
  const state = new NavigatorState();

  return ui.custom<void>(
    (tui: TUI, theme: Theme, _keybindings, done: (r: undefined) => void) => {
      const rerender = () => tui.requestRender();
      const markdownTheme = getMarkdownTheme();
      const renderCache = new NavigatorTextRenderCache();
      // 导航器要「全部事件」：任何一次状态变化都得重绘，含终结事件。
      const events = WORKFLOW_EVENT_NAMES;
      const onEvent = () => {
        // 这里不再急切地 model.visible()：每次调用都重建整个
        // 可见模型（storage.list() + 每个已存脚本一次 SHA-256 + 运行聚合），
        // 而事件按每个流式 agent ~4 次/秒触发。渲染帧自己会计算
        // model.visible() 并 reconcile 选择，重建因此被合并进帧里。
        rerender();
      };
      for (const ev of events) manager.on(ev, onEvent);

      // 每个并行 agent 的历史每秒可更新数次，但只有 agent 详情消费这些
      // 更新，因此忽略无关 agent，并把对应更新合并到适度的尾随重绘节奏。
      let historyRenderTimer: ReturnType<typeof setTimeout> | undefined;
      let historyRenderTarget: { runId: string; agentId: number } | undefined;
      const onAgentHistory = (event: { runId: string; agentId?: number }) => {
        if (
          state.kind !== "detail" ||
          event.runId !== state.runId ||
          event.agentId === undefined ||
          event.agentId !== state.agentId
        ) {
          return;
        }
        // 重绘已排定时仍保留最新的匹配目标。若合并窗口内导航切换了
        // agent，待处理的重绘应跟随新 agent，而不是最初创建共享计时器
        // 的那个事件。
        historyRenderTarget = { runId: event.runId, agentId: event.agentId };
        if (historyRenderTimer) return;
        historyRenderTimer = setTimeout(() => {
          historyRenderTimer = undefined;
          const target = historyRenderTarget;
          historyRenderTarget = undefined;
          if (target && state.kind === "detail" && target.runId === state.runId && target.agentId === state.agentId) {
            rerender();
          }
        }, 125);
        (historyRenderTimer as { unref?: () => void }).unref?.();
      };
      manager.on("agentHistory", onAgentHistory);

      const cleanup = () => {
        for (const ev of events) manager.off(ev, onEvent);
        manager.off("agentHistory", onAgentHistory);
        if (historyRenderTimer) clearTimeout(historyRenderTimer);
        historyRenderTimer = undefined;
        historyRenderTarget = undefined;
      };

      const act = async (data: string) => {
        const key = parseKey(data);
        const snapshot = () => model.visible(state.effectiveFilter());
        const notifyMutation = (verb: string, result: SavedWorkflowMutationResult) => {
          if (result.ok) ui.notify(verb, "info");
          else ui.notify(result.message, "error");
        };
        const executeConfirmed = (action: ConfirmKind, target: ItemIdentity) => {
          if (target.kind === "run") {
            const item = model.runs().find((candidate) => candidate.runId === target.runId);
            if (!item) return;
            const status = item.status;
            if (action === "pause") {
              if (status !== "running") {
                ui.notify(`无法暂停 ${target.runId}`, "warning");
                return;
              }
              ui.notify(
                manager.pause(target.runId) ? `已暂停 ${target.runId}` : `无法暂停 ${target.runId}`,
                "info",
              );
            } else if (action === "stop") {
              if (status !== "running" && status !== "paused") {
                ui.notify(`无法停止 ${target.runId}`, "warning");
                return;
              }
              ui.notify(manager.stop(target.runId) ? `已停止 ${target.runId}` : `无法停止 ${target.runId}`, "info");
            } else if (action === "deleteRun") {
              const ok = manager.deleteRun(target.runId);
              ui.notify(ok ? `已删除 ${target.runId}` : `无法删除 ${target.runId}`, ok ? "info" : "warning");
              if (ok && state.runId === target.runId) state.back();
            }
            return;
          }
          if (action !== "deleteSaved") return;
          const workflow = model.saved().find((candidate) => sameIdentity(target, savedIdentity(candidate)));
          if (!workflow) {
            ui.notify("该已保存 workflow 已不存在。", "warning");
            return;
          }
          const result = model.deleteSaved(workflow);
          if (result.ok) savedCommands.unclaim(workflow.name);
          notifyMutation(`已删除 /${workflow.name}`, result);
          if (result.ok && state.kind === "savedDetail") state.back();
        };
        try {
          // 文本模式独占所有按键。防止粘贴文本、Unicode 或控制序列
          // 泄漏到破坏性的浏览绑定中。
          if (state.mode === "filter" || state.mode === "rename") {
            if (key === "escape" || key === "esc") state.cancelInput();
            else if (key === "backspace" || data === String.fromCharCode(127) || data === "\b") state.backspaceInput();
            else if (key === "enter" || key === "return") {
              if (state.mode === "filter") state.applyFilter(model);
              else if (!isSafeSavedWorkflowName(state.draft)) {
                ui.notify(
                  "已保存 workflow 的名称必须是非空、可作斜杠命令的安全名称，且不能含空白、控制字符或路径。",
                  "warning",
                );
              } else {
                const rename = state.takeRename();
                if (rename) {
                  const workflow = model
                    .saved()
                    .find((candidate) => sameIdentity(rename.target, savedIdentity(candidate)));
                  if (!workflow) ui.notify("该已保存 workflow 已不存在。", "warning");
                  else if (rename.name === workflow.name) ui.notify(`已保留 /${workflow.name}`, "info");
                  else {
                    const availability = savedCommands.availability(rename.name);
                    if (!availability.ok) ui.notify(availability.message, "error");
                    else {
                      const result = model.renameSaved(workflow, rename.name);
                      if (!result.ok) ui.notify(result.message, "error");
                      else if (!result.workflow) ui.notify("重命名未返回已保存的 workflow。", "error");
                      else {
                        const saved = result.workflow;
                        state.replaceSavedIdentity(rename.target, saved);
                        const registered = savedCommands.register(saved);
                        if (!registered.ok)
                          ui.notify(`已重命名 /${workflow.name} 为 /${saved.name}，但 ${registered.message}`, "error");
                        else ui.notify(`已重命名 /${workflow.name} 为 /${saved.name}`, "info");
                      }
                    }
                  }
                }
              }
            } else state.appendInput(data);
            rerender();
            return;
          }
          if (state.mode === "confirm") {
            const pendingAction = state.confirmationAction;
            const action: ConfirmKind | undefined =
              (pendingAction === "pause" && key === "p") ||
              (pendingAction === "deleteRun" && key === "d") ||
              ((pendingAction === "stop" || pendingAction === "deleteSaved") && key === "x")
                ? pendingAction
                : undefined;
            const target = action ? state.confirm(action, snapshot()) : undefined;
            if (target && action) executeConfirmed(action, target);
            else state.cancelConfirmation();
            rerender();
            return;
          }

          if (state.mode === "worktreeCleanup") {
            if (key === "escape" || key === "esc" || key === "left" || key === "q") {
              state.exitWorktreeCleanup();
              rerender();
              return;
            }
            if (key === "up" || key === "k") {
              state.moveWorktree(-1);
              rerender();
              return;
            }
            if (key === "down" || key === "j") {
              state.moveWorktree(1);
              rerender();
              return;
            }
            if (key === "space") {
              if (!state.toggleWorktreeSelection()) {
                ui.notify("该行不可勾选删除（仅靠猜测 / 占用 / 运行中）", "warning");
              }
              rerender();
              return;
            }
            if (key === "enter" || key === "return" || key === "d") {
              const paths = state.selectedWorktreePaths();
              const runId = state.worktreeRunId;
              if (!runId) {
                state.exitWorktreeCleanup();
                rerender();
                return;
              }
              if (!paths.length) {
                ui.notify("未勾选可删项（默认全保留；Space 勾选可删行）", "info");
                rerender();
                return;
              }
              // M1：导航器路径必须二次确认；无 ui.confirm 则 fail-closed，不调 cleanup。
              if (typeof ui.confirm !== "function") {
                ui.notify("无法确认删除（宿主未提供确认框）；已取消", "warning");
                rerender();
                return;
              }
              const mgr = opts.getManager?.() ?? manager;
              const confirmFn = async (message: string) =>
                Boolean(await ui.confirm!("清理 worktree", message));
              try {
                const result = await mgr.cleanupRunWorktrees(runId, paths, { confirm: confirmFn });
                if (!result.ok) {
                  ui.notify(
                    result.reason === "cancelled"
                      ? "已取消清理"
                      : `清理未执行：${result.reason}`,
                    result.reason === "cancelled" ? "info" : "warning",
                  );
                } else {
                  const skipped = result.failed.length
                    ? `；跳过 ${result.failed.length}：${result.failed.map((f) => f.reason).join(",")}`
                    : "";
                  ui.notify(`已删除 ${result.deleted.length} 棵 worktree${skipped}`, "info");
                  // 刷新列表
                  const listed = await mgr.listRunWorktrees(runId);
                  if (listed.ok) {
                    state.beginWorktreeCleanup(
                      runId,
                      listed.rows,
                      listed.lexicalSeal || listed.sealReal,
                      listed.rows.length ? "" : "（无残留）",
                    );
                  } else {
                    state.exitWorktreeCleanup();
                  }
                }
              } catch (error) {
                ui.notify(`清理失败：${error instanceof Error ? error.message : error}`, "error");
              }
              rerender();
              return;
            }
            if (key === "m") {
              // M1：合并勾选且 mergeable 的 pi/wf 分支进当前 HEAD
              const paths = state.selectedMergeableWorktreePaths();
              const runId = state.worktreeRunId;
              if (!runId) {
                state.exitWorktreeCleanup();
                rerender();
                return;
              }
              if (!paths.length) {
                ui.notify("未勾选可并项（需日志旁证 + pi/wf 分支；Space 勾选）", "info");
                rerender();
                return;
              }
              if (typeof ui.confirm !== "function") {
                ui.notify("无法确认合并（宿主未提供确认框）；已取消", "warning");
                rerender();
                return;
              }
              const mgr = opts.getManager?.() ?? manager;
              const confirmFn = async (message: string) =>
                Boolean(await ui.confirm!("合并 worktree 分支", message));
              try {
                const result = await mgr.mergeRunWorktrees(runId, paths, {
                  confirm: confirmFn,
                  cleanupAfter: false,
                });
                if (!result.ok) {
                  const failBit = result.failed
                    ? `：${result.failed.code} ${result.failed.detail}`
                    : "";
                  ui.notify(
                    result.reason === "cancelled"
                      ? "已取消合并"
                      : `合并未完成（${result.reason}${failBit}）；已成功 ${result.merged.length} 个不回滚`,
                    result.reason === "cancelled" ? "info" : "warning",
                  );
                } else {
                  ui.notify(
                    `已合并 ${result.merged.length} 个分支进当前检出（--no-ff；未自动清理）`,
                    "info",
                  );
                }
                const listed = await mgr.listRunWorktrees(runId);
                if (listed.ok) {
                  state.beginWorktreeCleanup(
                    runId,
                    listed.rows,
                    listed.lexicalSeal || listed.sealReal,
                    listed.rows.length ? "" : "（无残留）",
                  );
                }
              } catch (error) {
                ui.notify(`合并失败：${error instanceof Error ? error.message : error}`, "error");
              }
              rerender();
              return;
            }
            return;
          }

          if (state.mode === "filePager") {
            // M1：仅滚动与 esc/left；显式忽略 d/r/R/f/w/x/p/s/T 等副作用键
            const pageSize = Math.max(1, (tui.terminal?.rows ?? 24) - 10);
            if (key === "escape" || key === "esc" || key === "left") {
              state.exitFilePager();
              rerender();
              return;
            }
            if (key === "up" || key === "k") {
              state.scrollFilePager(-1, pageSize);
              rerender();
              return;
            }
            if (key === "down" || key === "j") {
              state.scrollFilePager(1, pageSize);
              rerender();
              return;
            }
            if (key === "pageUp" || key === "ctrl+u" || key === "ctrl+b") {
              state.scrollFilePager(-pageSize, pageSize);
              rerender();
              return;
            }
            if (key === "pageDown" || key === "ctrl+d" || key === "ctrl+f" || key === "space") {
              state.scrollFilePager(pageSize, pageSize);
              rerender();
              return;
            }
            if (key === "home" || key === "g") {
              state.jumpFilePager("start", pageSize);
              rerender();
              return;
            }
            if (key === "end" || key === "G" || key === "shift+g") {
              state.jumpFilePager("end", pageSize);
              rerender();
              return;
            }
            // 忽略：d r R f w x p s T y q enter 等 — 不调 deleteRun/resume/cleanup/fork/开策略
            rerender();
            return;
          }

          const item = state.kind === "runs" ? state.currentItem(snapshot()) : undefined;
          const action = keyToAction(key, state.kind, item?.kind);
          switch (action.type) {
            case "move":
              if (state.kind === "runs") state.moveRuns(action.delta, snapshot());
              else state.move(action.delta, currentCount(state, model), snapshot());
              break;
            case "page":
              state.movePage(action.direction, currentCount(state, model), snapshot());
              break;
            case "jump":
              state.jump(action.edge, currentCount(state, model), snapshot());
              break;
            case "toggleTail":
              state.toggleTail();
              break;
            case "togglePager":
              state.togglePager();
              break;
            case "openPager":
              state.openPager();
              break;
            case "filter":
              state.beginFilter();
              break;
            case "rename": {
              const workflow = state.activeSaved(snapshot(), model.saved());
              if (workflow) state.beginRename(workflow);
              break;
            }
            case "drill":
              state.drill(model, snapshot());
              break;
            case "back":
              if (!state.back()) {
                cleanup();
                done(undefined);
              }
              break;
            case "close":
              cleanup();
              done(undefined);
              return;
            case "deleteSaved": {
              const workflow = state.activeSaved(snapshot(), model.saved());
              if (workflow) state.beginConfirmation("deleteSaved", savedIdentity(workflow), snapshot());
              break;
            }
            case "deleteRun": {
              const runId = state.activeRunId(model, snapshot()) ?? state.runId;
              if (runId) state.beginConfirmation("deleteRun", { kind: "run", runId }, snapshot());
              break;
            }
            case "pause": {
              const runId = state.activeRunId(model, snapshot());
              if (runId) state.beginConfirmation("pause", { kind: "run", runId }, snapshot());
              break;
            }
            case "stop": {
              const runId = state.activeRunId(model, snapshot());
              if (runId) state.beginConfirmation("stop", { kind: "run", runId }, snapshot());
              break;
            }
            case "restart": {
              const id = state.activeRunId(model, snapshot());
              const run = id ? manager.listRuns().find((candidate) => candidate.runId === id) : undefined;
              if (!run?.script) {
                ui.notify(id ? `无法重启 ${id}（未保存脚本）` : "未选择可重启的运行", "warning");
                break;
              }
              // S1：与 f/R 一致——无 confirm → fail-closed，避免误触烧 token
              if (typeof ui.confirm !== "function") {
                ui.notify("无法确认重启（宿主未提供确认框）；已取消", "warning");
                break;
              }
              const ok = Boolean(
                await ui.confirm(
                  "重启运行",
                  `确认新开 run（新 runId）？来源 ${id} · ${run.workflowName || "workflow"}`,
                ),
              );
              if (!ok) {
                ui.notify("已取消重启", "info");
                break;
              }
              try {
                const { runId: newId } = manager.startInBackground(run.script, run.args);
                ui.notify(`已重启 ${run.workflowName || "workflow"}（新运行 ID：${newId}）`, "info");
              } catch (error) {
                ui.notify(
                  `重启 ${run.workflowName || "workflow"} 失败：${error instanceof Error ? error.message : error}`,
                  "error",
                );
              }
              break;
            }
            case "save": {
              const id = state.activeRunId(model, snapshot());
              const run = id ? manager.listRuns().find((candidate) => candidate.runId === id) : undefined;
              const storage = opts.getStorage?.() ?? opts.storage;
              if (!run?.script) ui.notify("没有可保存的运行脚本", "warning");
              else if (!storage) ui.notify("无法保存（未配置存储）", "error");
              else {
                const name = run.workflowName || "workflow";
                const availability = savedCommands.availability(name);
                if (!availability.ok) {
                  ui.notify(availability.message, "error");
                  break;
                }
                try {
                  const saved = storage.save({
                    name,
                    description: run.workflowName,
                    script: run.script,
                  });
                  const registered = savedCommands.register(saved);
                  ui.notify(
                    registered.ok ? `已保存 /${name}` : `已保存 /${name}，但 ${registered.message}`,
                    registered.ok ? "info" : "error",
                  );
                } catch (error) {
                  ui.notify(error instanceof Error ? error.message : String(error), "error");
                }
              }
              break;
            }
            case "timeline": {
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("未选择运行，无法打开时间轴", "warning");
                break;
              }
              // M6：滚到与 resolveFailedForceLiveTarget 同 callId 的行；找不到 → 0
              const studio = model.studio(id);
              let cursor = 0;
              let scroll = 0;
              if (studio?.timeline?.length) {
                const run = manager.listRuns().find((r) => r.runId === id);
                const live = manager.getRun(id);
                const liveAgents = live
                  ? Array.isArray(live.snapshot.agents)
                    ? live.snapshot.agents
                    : []
                  : undefined;
                const target = run
                  ? resolveFailedForceLiveTarget(
                      {
                        runId: run.runId,
                        error: run.error,
                        errorCode: run.errorCode,
                        agents: run.agents,
                      },
                      liveAgents,
                    )
                  : undefined;
                const idx = indexOfFailedTimelineTarget(studio.timeline, target?.callId);
                if (idx >= 0) {
                  cursor = idx;
                  scroll = timelineBodyOffset(studio.timeline, idx);
                }
              }
              state.enterTimeline(id, { cursor, scroll });
              break;
            }
            case "forkJournal": {
              // DW Fork-from-journal：resumeFromRunId + prefix（明确不是 Pi ctx.fork / session fork）
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              const run = id ? manager.listRuns().find((candidate) => candidate.runId === id) : undefined;
              if (!id || !run?.script) {
                ui.notify(id ? `无法 Fork ${id}（无脚本）` : "未选择可 Fork 的运行", "warning");
                break;
              }
              // M6/A8：与 r/R/d/w 一致——无 ui.confirm → fail-closed，不调 resume
              if (typeof ui.confirm !== "function") {
                ui.notify("无法确认 Fork（宿主未提供确认框）；已取消", "warning");
                break;
              }
              const forkOk = Boolean(
                await ui.confirm(
                  "DW Fork-from-journal",
                  `确认从 journal Fork 运行 ${id}？（resume prefix，非 Pi ctx.fork）`,
                ),
              );
              if (!forkOk) {
                ui.notify("已取消 Fork", "info");
                break;
              }
              const uiConfirm = async (message: string) =>
                Boolean(await ui.confirm!("DW Fork-from-journal", message));
              try {
                const ok = await manager.resume(id, {
                  script: run.script,
                  args: run.args,
                  resumeMode: "prefix",
                  confirm: uiConfirm,
                });
                ui.notify(
                  ok
                    ? `已 DW Fork-from-journal（resume prefix）· ${id}（非 Pi ctx.fork）`
                    : `无法 Fork ${id}`,
                  ok ? "info" : "warning",
                );
              } catch (error) {
                ui.notify(`Fork 失败：${error instanceof Error ? error.message : error}`, "error");
              }
              break;
            }
            case "resetCheckpoint": {
              // M8：清除未结算 HITL（≠ R/r forceLive）；无 ui.confirm → fail-closed
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("未选择运行", "warning");
                break;
              }
              const live = manager.getRun(id);
              const run = manager.listRuns().find((candidate) => candidate.runId === id);
              const status = live?.status ?? run?.status;
              const cp = live?.checkpoint ?? run?.checkpoint;
              const unsettled =
                cp && (cp.status === "waiting" || cp.status === "resuming") ? cp : undefined;
              if (status !== "paused" || !unsettled) {
                ui.notify("当前无未结算人工闸可清除（仅 paused + waiting/resuming）", "warning");
                break;
              }
              if (typeof ui.confirm !== "function") {
                ui.notify("无法确认清除人工闸（宿主未提供确认框）；已取消", "warning");
                break;
              }
              const uiConfirm = async (title: string, message: string) =>
                Boolean(await ui.confirm!(title, message));
              try {
                const ok = await manager.resetCheckpoint(id, unsettled.checkpointId, {
                  confirm: uiConfirm,
                });
                ui.notify(
                  ok
                    ? "人工闸已清除（保持 paused）；请重新 attach 或自行 resume"
                    : "已取消清除人工闸",
                  "info",
                );
              } catch (error) {
                ui.notify(`清除人工闸失败：${error instanceof Error ? error.message : error}`, "error");
              }
              break;
            }
            case "rerunFrom": {
              // 从时间轴选中行 forceLive（≠ fork / ≠ HITL 重答）；无 confirm → fail-closed
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              const studio = id ? model.studio(id) : undefined;
              const entry = studio?.timeline[state.cursor];
              const callId = entry?.callId;
              const run = id ? manager.listRuns().find((candidate) => candidate.runId === id) : undefined;
              if (!id || !callId) {
                ui.notify(
                  id ? "当前行无可重跑的 callId（请选中带 callId 的 agent 行）" : "未选择运行",
                  "warning",
                );
                break;
              }
              const result = await confirmAndForceLiveFrom(
                ui,
                (runId, opts) => manager.resume(runId, opts),
                {
                  runId: id,
                  callId,
                  title: "从指定点重跑",
                  cost: run?.tokenUsage?.cost,
                },
              );
              if (result.ok) {
                const mgr = opts.getManager?.() ?? manager;
                try {
                  const listed = await mgr.listRunWorktrees(id);
                  if (listed.ok) {
                    state.beginWorktreeCleanup(
                      id,
                      listed.rows,
                      listed.lexicalSeal || listed.sealReal,
                      listed.rows.length
                        ? "重跑已启动；旧树默认保留，Space 勾选后 Enter/d 确认删除"
                        : "重跑已启动；无相关 worktree",
                    );
                  }
                } catch {
                  // 列表失败不挡重跑结果通知
                }
              }
              break;
            }
            case "rerunFromFailed": {
              // 失败一键 R：仅 failed 露有效动作（H1-A）；与 timeline r 同确认流
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("未选择运行", "warning");
                break;
              }
              const run = manager.listRuns().find((candidate) => candidate.runId === id);
              const live = manager.getRun(id);
              const status = live?.status ?? run?.status;
              const gate = rerunFromFailedGate(status);
              if (gate === "aborted") {
                ui.notify(ABORTED_RERUN_NOTIFY, "warning");
                break;
              }
              if (gate === "missing") {
                ui.notify("未找到运行", "warning");
                break;
              }
              if (gate === "not-failed") {
                ui.notify(`当前状态 ${status} 不能从失败步重跑（仅 failed）`, "warning");
                break;
              }
              if (!run) {
                ui.notify("未找到运行", "warning");
                break;
              }
              const liveAgents = live
                ? (Array.isArray(live.snapshot.agents) ? live.snapshot.agents : [])
                : undefined;
              const runPick = {
                runId: run.runId,
                error: run.error,
                errorCode: run.errorCode,
                agents: run.agents,
              };
              // preferred：detail / agents 用当前 agent；runs / phases 默认锚
              let preferred: { callId?: string; agentId?: number } | undefined;
              if (state.kind === "detail" && state.agentId != null) {
                preferred = { agentId: state.agentId };
              } else if (state.kind === "agents" && state.runId && state.phase) {
                const rows = model.agents(state.runId, state.phase);
                const row = rows[state.cursor];
                if (row) preferred = { agentId: row.id };
              }
              const target = preferred
                ? resolveFailedForceLiveTargetForView(runPick, liveAgents, preferred)
                : resolveFailedForceLiveTarget(runPick, liveAgents);
              if (!target) {
                ui.notify("无可重跑锚点（无带 callId 的失败步）；可开 T 时间轴手动选", "warning");
                break;
              }
              const result = await confirmAndForceLiveFrom(
                ui,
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
                const mgr = opts.getManager?.() ?? manager;
                try {
                  const listed = await mgr.listRunWorktrees(id);
                  if (listed.ok) {
                    state.beginWorktreeCleanup(
                      id,
                      listed.rows,
                      listed.lexicalSeal || listed.sealReal,
                      listed.rows.length
                        ? "重跑已启动；旧树默认保留，Space 勾选后 Enter/d 确认删除"
                        : "重跑已启动；无相关 worktree",
                    );
                  }
                } catch {
                  // 列表失败不挡重跑结果通知
                }
              }
              break;
            }
            case "openLog":
            case "openPolicy": {
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("无 run", "warning");
                break;
              }
              const kind = action.type === "openLog" ? "log" : "policy";
              const cwd = opts.getCwd?.() ?? opts.cwd ?? process.cwd();
              try {
                const opened = await openRunSidecarFile({ cwd, runId: id, kind });
                if (!opened.ok) {
                  ui.notify(opened.reason, "warning");
                  break;
                }
                state.beginFilePager(opened);
                ui.notify(
                  kind === "log"
                    ? `只读 · ${opened.title}`
                    : `只读 · ${opened.title}（不是 HMAC 校验）`,
                  "info",
                );
              } catch (error) {
                ui.notify(`打开失败：${error instanceof Error ? error.message : error}`, "error");
              }
              break;
            }
            case "openSealedPolicy": {
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("无 run", "warning");
                break;
              }
              const studio = model.studio(id);
              let agentLabel: string | undefined;
              if (state.kind === "detail" && state.runId && state.phase && state.agentId != null) {
                const rows = model.agents(state.runId, state.phase);
                const row = rows.find((a) => a.id === state.agentId) ?? rows[state.cursor];
                if (row?.label) agentLabel = row.label;
              } else if (state.kind === "agents" && state.runId && state.phase) {
                const row = model.agents(state.runId, state.phase)[state.cursor];
                if (row?.label) agentLabel = row.label;
              }
              const taskKey = resolveSealedPolicyTaskKey({
                timelineCursor: state.kind === "timeline" ? state.cursor : undefined,
                timeline: studio?.timeline,
                denied: studio?.denied,
                agentLabel,
              });
              if (!taskKey) {
                ui.notify("无 taskKey（在时间轴选中 DENIED 行再按 y）", "warning");
                break;
              }
              const cwd = opts.getCwd?.() ?? opts.cwd ?? process.cwd();
              try {
                const opened = await openSealedPolicyFile({ cwd, runId: id, taskKey });
                if (!opened.ok) {
                  ui.notify(opened.reason, "warning");
                  break;
                }
                state.beginFilePager(opened);
                ui.notify(`只读 · 密封 TaskPolicy · ${opened.title}`, "info");
              } catch (error) {
                ui.notify(`打开失败：${error instanceof Error ? error.message : error}`, "error");
              }
              break;
            }
            case "worktreeCleanup": {
              const id = state.activeRunId(model, snapshot()) ?? state.runId;
              if (!id) {
                ui.notify("未选择运行", "warning");
                break;
              }
              const mgr = opts.getManager?.() ?? manager;
              try {
                const listed = await mgr.listRunWorktrees(id);
                if (!listed.ok) {
                  ui.notify(`无法列出 worktree：${listed.reason}`, "warning");
                  break;
                }
                const seal = listed.lexicalSeal || listed.sealReal || "";
                state.beginWorktreeCleanup(
                  id,
                  listed.rows,
                  seal,
                  listed.rows.length
                    ? ""
                    : "无相关 worktree（或密封根不存在）",
                );
                ui.notify(
                  listed.rows.length
                    ? `worktree 清理 · ${id}（默认全保留，无一预勾选；Space 勾选 · Enter/d 确认删除）`
                    : `worktree 清理 · ${id} 无条目`,
                  "info",
                );
              } catch (error) {
                ui.notify(`列出 worktree 失败：${error instanceof Error ? error.message : error}`, "error");
              }
              break;
            }
            default:
              return;
          }
        } catch (error) {
          ui.notify(`workflow 操作失败：${error instanceof Error ? error.message : error}`, "error");
        }
        rerender();
      };

      // 把渲染内容包进可视边框，增强与屏幕边界的对比。沿用 pi-ask-user
      // 的同一模式：
      //   上边框 ──╭───╮
      //   侧边框 │ … │
      //   下边框╰───╯
      let _focused = false;
      const component: Component & Focusable & { dispose?(): void } = {
        get focused(): boolean {
          return _focused;
        },
        set focused(v: boolean) {
          _focused = v;
        },
        render: (width: number) => {
          // 聚焦时边框更亮，否则静音
          const borderColor = (s: string) => (_focused ? theme.fg("accent", s) : theme.fg("borderMuted", s));
          const titleColor = (s: string) => (_focused ? theme.fg("dim", theme.bold(s)) : theme.fg("muted", s));
          const bgColor = (s: string) => theme.bg("customMessageBg", s);
          const innerWidth = Math.max(10, width - BOX_BORDER_OVERHEAD);
          // 让导航器自身的视口匹配浮层的 92% maxHeight；否则宿主会在
          // 分页器有机会把它们滚入视野之前截断页脚与底边框。
          const terminalRows = tui.terminal?.rows ?? 24;
          const overlayRows = Math.max(8, Math.floor(terminalRows * 0.92));
          const contentRows = Math.max(6, overlayRows - 2); // 上下两条边框
          const raw = model.withRenderFrame(() =>
            renderNavigatorFrame(state, model, innerWidth, theme, contentRows, markdownTheme, renderCache),
          );
          const title = titleColor(" 工作流 ");
          const topBorder =
            borderColor("╭─") + title + borderColor("─".repeat(Math.max(0, innerWidth - 7))) + borderColor("╮");
          const botBorder = borderColor(`╰${"─".repeat(Math.max(0, innerWidth + 2))}╯`);
          const wrapAndBg = (line: string) => {
            const padded = truncateToWidth(line, innerWidth, "", true);
            const fullLine = borderColor(BOX_BORDER_LEFT) + padded + borderColor(BOX_BORDER_RIGHT);
            // 填充尾部空白，保证背景色横贯整行宽度一致
            const trailingPad = width - visibleWidth(fullLine);
            return bgColor(fullLine + (trailingPad > 0 ? " ".repeat(trailingPad) : ""));
          };
          return [bgColor(topBorder), ...raw.map(wrapAndBg), bgColor(botBorder)];
        },
        handleInput: (data: string) => act(data),
        invalidate: () => {},
        dispose: () => cleanup(),
      };
      return component;
    },
    // 宽敞的浮层带视觉边距，让边框与终端边缘区分开。
    // 通过 opts.anchor="right-center" 支持侧栏模式。
    {
      overlay: true,
      overlayOptions: {
        width: opts.anchor === "right-center" ? "60%" : "94%",
        maxHeight: "92%",
        anchor: opts.anchor ?? "center",
        margin: 1,
      },
    },
  );
}
