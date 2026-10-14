/**
 * 将已保存的 workflow 作为 `/<name>` 斜杠命令。每个已保存的 workflow 都成为一个
 * 运行其脚本的命令，把解析后的参数作为 `args` 传入。
 */

import { createCodingTools, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { sanitizeRenderText } from "../../infra/runtime/sanitize.js";
import { runWorkflow, type WorkflowRunResult } from "../../workflow/index.js";
import type { WorkflowManager } from "../../manager/index.js";
import type { SavedWorkflow, WorkflowStorage } from "../../infra/persistence/saved.js";
import type { SavedCommandsPort } from "../../ui/navigator/open.js";
import { claimCommand, commandOwner, isCommandRegistered, unclaimCommand } from "../registry.js";
import { backgroundStartNotice } from "../../ui/display/index.js";

function savedCommandOwnedByExtension(pi: ExtensionAPI, name: string): boolean {
  const owner = commandOwner(pi, name);
  return owner === "builtin" || owner === "saved";
}

/**
 * Pi 无法注销斜杠命令。在保存或重命名落到磁盘之前，区分本扩展拥有的命令与
 * Pi/其他扩展提供的命令，避免覆盖他人命令。
 */
export function savedWorkflowCommandAvailability(
  pi: ExtensionAPI,
  name: string,
): { ok: true } | { ok: false; message: string } {
  if (!isCommandRegistered(pi, name) || savedCommandOwnedByExtension(pi, name)) return { ok: true };
  return { ok: false, message: `/${name} 已由 Pi 或其他扩展提供，无法注册该名称。` };
}

function reportText(result: WorkflowRunResult): string {
  const r = result.result as { report?: unknown } | undefined;
  if (r && typeof r.report === "string" && r.report.trim()) return r.report;
  return JSON.stringify(result.result, null, 2);
}

/**
 * 将命令参数字符串解析为脚本的 `args` 对象。支持 `key=value` 标记，其余内容收集到
 * `_`（以及 `_raw`）中。声明的参数默认值填充缺失的键。
 */
export function parseCommandArgs(raw: string, parameters?: SavedWorkflow["parameters"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const positional: string[] = [];
  for (const tok of raw.trim().split(/\s+/).filter(Boolean)) {
    const eq = tok.indexOf("=");
    if (eq > 0) out[tok.slice(0, eq)] = tok.slice(eq + 1);
    else positional.push(tok);
  }
  out._ = positional.join(" ");
  out._raw = raw.trim();
  for (const [key, spec] of Object.entries(parameters ?? {})) {
    if (out[key] === undefined && spec.default !== undefined) {
      // 回读注入：saved JSON 的 default 是低信任输入，注入到 args 前净化。
      out[key] = typeof spec.default === "string" ? sanitizeRenderText(spec.default) : spec.default;
    }
  }
  return out;
}

/** 将已保存的 workflow 注册为 `/<name>` 命令（幂等）。
 * 提供 WorkflowManager 时，workflow 经其运行（在 /workflows TUI 中可见、后台执行、
 * 任务面板显示），否则回退到内联 runWorkflow()（前台，无 TUI 跟踪）。
 *
 * Pi 没有 `unregisterCommand`，因此 workflow 被删除后无法在会话中途移除命令
 * （下次启动时会正确消失，因为 registerAllSavedWorkflows 只注册存储中存在的）。
 * 可选的 `exists` 谓词让处理器在调用时检测该情况并提示用户重载，而不是静默地
 * 重新运行已删除的 workflow。 */
export function registerSavedWorkflow(
  pi: ExtensionAPI,
  cwd: string | (() => string),
  wf: Pick<SavedWorkflow, "name" | "description" | "script" | "parameters">,
  manager?: WorkflowManager | (() => WorkflowManager | undefined),
  exists?: () => boolean,
  /**
   * 该命令 workflow 的实时加载器，优先于注册时的 `wf` 快照：进程内项目切换后，
   * 同一斜杠命令名可能在新项目存储中解析到不同脚本（或根本解析不到）。省略时，
   * `wf` 将作为冻结快照使用。
   */
  loadWorkflow?: () => Pick<SavedWorkflow, "name" | "description" | "script" | "parameters"> | null | undefined,
): { ok: true } | { ok: false; message: string } {
  const availability = savedWorkflowCommandAvailability(pi, wf.name);
  if (!availability.ok) return availability;
  if (isCommandRegistered(pi, wf.name)) return { ok: true };
  const getCwd = typeof cwd === "function" ? cwd : () => cwd;
  const getManager = typeof manager === "function" ? manager : () => manager;
  try {
    pi.registerCommand(wf.name, {
      description: wf.description || `已保存 workflow：${wf.name}`,
      async handler(args: string, ctx: ExtensionCommandContext) {
        // 在调用时解析 workflow，使跨项目会话切换能拾取目标项目的脚本（或报告删除），
        // 而非重放源项目注册时的快照。
        const liveWf = loadWorkflow ? loadWorkflow() : exists && !exists() ? null : wf;
        if (!liveWf) {
          ctx.ui.notify(
            `/${wf.name} 在当前项目不可用，请重载会话以移除过期的命令。`,
            "warning",
          );
          return;
        }
        try {
          const liveManager = getManager();
          if (liveManager) {
            // 通过 WorkflowManager 的后台路径运行：处理器立即返回（在此 await 会阻塞整个
            // 会话，不在此 await），进度显示在 /workflows TUI 和任务面板中，installResultDelivery
            // 在完成时把结果回传到对话——若在这里也发送会产生重复。
            const { runId } = liveManager.startInBackground(liveWf.script, parseCommandArgs(args, liveWf.parameters));
            ctx.ui.notify(backgroundStartNotice(liveWf.name, runId, ctx.mode, "结果"), "info");
            return;
          }
          // 回退：内联 runWorkflow（前台，无 TUI 跟踪，会阻塞）。
          const liveCwd = getCwd();
          ctx.ui.notify(`正在启动 /${liveWf.name}…`, "info");
          const result = await runWorkflow(liveWf.script, {
            cwd: liveCwd,
            args: parseCommandArgs(args, liveWf.parameters),
            tools: createCodingTools(liveCwd),
            onPhase: (title) => ctx.ui.setStatus(`wf:${liveWf.name}`, `${liveWf.name}: ${title}`),
          });
          ctx.ui.setStatus(`wf:${liveWf.name}`, undefined);
          await pi.sendMessage({
            customType: `workflow:${liveWf.name}`,
            content: reportText(result),
            display: true,
          });
        } catch (error) {
          ctx.ui.setStatus(`wf:${liveWf.name}`, undefined);
          ctx.ui.notify(`/${liveWf.name} 运行失败：${error instanceof Error ? error.message : error}`, "error");
        }
      },
    });
    claimCommand(pi, wf.name, "saved");
    return { ok: true };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** 注册存储中找到的每个已保存 workflow。
 * 提供 WorkflowManager 时，workflow 经其运行（在 /workflows TUI 中可见、后台执行、
 * 任务面板显示）。幂等：已注册的名称（含来自先前项目的）在注册时被跳过，但每个
 * 处理器按名称从实时存储重新加载，因此后续项目切换会执行目标项目的脚本。
 * 在跨项目 session_start 后再次调用，以拾取仅目标项目存在的名称。 */
export function registerAllSavedWorkflows(
  pi: ExtensionAPI,
  cwd: string | (() => string),
  storage: WorkflowStorage | (() => WorkflowStorage),
  manager?: WorkflowManager | (() => WorkflowManager | undefined),
): void {
  const getStorage = typeof storage === "function" ? storage : () => storage;
  const getCwd = typeof cwd === "function" ? cwd : () => cwd;
  for (const wf of getStorage().list()) {
    const name = wf.name;
    registerSavedWorkflow(
      pi,
      getCwd,
      wf,
      manager,
      () => getStorage().load(name) != null,
      () => getStorage().load(name),
    );
  }
}

/**
 * 构造 `/workflows` 导航器所需的命令注册面：把 `pi` 与实时访问器闭合在
 * commands 侧，呈现层因此只需一个端口对象。
 */
export function createSavedCommands(deps: {
  pi: ExtensionAPI;
  getCwd: () => string;
  getManager: () => WorkflowManager;
  getStorage: () => WorkflowStorage | undefined;
}): SavedCommandsPort {
  const { pi, getCwd, getManager, getStorage } = deps;
  return {
    availability: (name) => savedWorkflowCommandAvailability(pi, name),
    register: (workflow) =>
      registerSavedWorkflow(
        pi,
        getCwd,
        workflow,
        getManager,
        () => getStorage()?.load(workflow.name) != null,
        () => getStorage()?.load(workflow.name),
      ),
    unclaim: (name) => unclaimCommand(pi, name),
  };
}
