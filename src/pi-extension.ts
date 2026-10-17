import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createCodingTools, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  claimWorkflowRuntime,
  discardWorkflowRuntime,
  handoffWorkflowRuntime,
  pauseStrandedWorkflowRuntime,
  SESSION_REPLACEMENT_REASONS,
  WORKFLOW_EXTENSION_SOURCE_ID,
  WORKFLOW_EXTENSION_VERSION,
  type WorkflowReloadRuntime,
} from "./commands/reload.js";
import {
  bindSessionDelivery,
  createWebTools,
  createWorkflowControlTool,
  createWorkflowStorage,
  createWorkflowTool,
  dropSessionDelivery,
  installResultDelivery,
  installTaskPanel,
  loadWorkflowSettings,
  registerAllSavedWorkflows,
  registerBuiltinWorkflows,
  registerPlanMode,
  registerWorkflowCommands,
  registerWorkflowModelsCommand,
  registerWorkflowProgressCommands,
  suspendResultDelivery,
  UsageLimitScheduler,
  WorkflowManager,
} from "./index.js";
import type { WorkflowStorage } from "./infra/persistence/saved.js";

export { installHostCreateAgentSession } from "./agents/agent/host-sdk.js";
export { installHostSessionCapture } from "./ui/delivery/host-session-capture.js";

/**
 * 只读探测会话头部（仅第一行）的大小上限。与 pi 自身约 1 MiB 的会话
 * 扫描无关——我们只需头部，故将读取量压得很小。
 */
const SESSION_HEADER_SCAN_BYTES = 64 * 1024;

/**
 * 只读探测会话 JSONL 文件头部行中的项目 cwd。
 * 不调用 SessionManager.open()——该 API 会创建目录、可能改写空文件/旧文件，
 * 并加载完整历史。用于 session_shutdown 时的 resume/fork 目标检查。
 * 不可读 / 过大 / 非会话文件返回 undefined；调用方按关闭原因决定是
 * 保守关闭还是放行。
 */
export function sessionFileCwd(sessionFile: string | undefined): string | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(4096);
    const chunks: string[] = [];
    let scanned = 0;
    while (scanned < SESSION_HEADER_SCAN_BYTES) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, SESSION_HEADER_SCAN_BYTES - scanned), null);
      if (n === 0) {
        chunks.push(decoder.end());
        break;
      }
      scanned += n;
      const chunk = decoder.write(buffer.subarray(0, n));
      const nl = chunk.indexOf("\n");
      if (nl !== -1) {
        chunks.push(chunk.slice(0, nl));
        break;
      }
      chunks.push(chunk);
    }
    const line = chunks.join("").trim();
    if (!line) return undefined;
    const entry = JSON.parse(line) as { type?: string; cwd?: unknown };
    if (entry.type !== "session" || typeof entry.cwd !== "string" || !entry.cwd) return undefined;
    return resolve(entry.cwd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略探测文件描述符上的关闭错误
      }
    }
  }
}

const TOOL_SEARCH_TOOL_NAME = "tool_search";

/**
 * 延迟暴露的工具在没有 tool_search 时必须补进活动集，否则没有任何发现路径。
 * 已在活动集里的名字不再重复加入。
 */
export function workflowToolsMissingFromActiveSet(active: readonly string[], names: readonly string[]): string[] {
  if (active.includes(TOOL_SEARCH_TOOL_NAME)) return [];
  return names.filter((name) => !active.includes(name));
}


/**
 * 终态后若已无 running/paused run，应从活动集摘掉 workflow_control。
 * 工具仍注册；模型若已记住名字，当回合内仍可能调用（sticky-active 只管发现面）。
 */
export function controlToolShouldStayActive(
  runs: readonly { status: string }[],
): boolean {
  return runs.some((r) => r.status === "running" || r.status === "paused");
}


function buildManagerOptions(cwd: string, storage: WorkflowStorage) {
  const settings = loadWorkflowSettings({ cwd });
  return {
    loadSavedWorkflow: (name: string) => storage.load(name)?.script,
    toolsets: {
      "web-research": () => [...createCodingTools(cwd), ...createWebTools()],
    },
    excludeSubagentTools: settings.excludeSubagentTools,
    defaultAgentTimeoutMs: settings.defaultAgentTimeoutMs ?? null,
    defaultTokenBudget: settings.defaultTokenBudget ?? null,
    concurrency: settings.defaultConcurrency,
    defaultAgentRetries: settings.defaultAgentRetries,
    persistAgentSessions: settings.persistAgentSessions,
    inheritMainModel: settings.inheritMainModel,
    subagentSkillPaths: settings.subagentSkillPaths,
    subagentExtensionPaths: settings.subagentExtensionPaths,
  };
}

export default function extension(pi: ExtensionAPI) {
  // 可变的主机状态。工具/命令通过 getter 解析，使 session_start 发现跨项目 cwd 时
  // 能替换 manager，而不留下仍指向源项目的闭包引用。
  //
  // 工厂创建时的 cwd 仅为 process.cwd()（Pi 不会把宿主会话的 cwd 传入工厂）。
  // 真正的会话 cwd 在 session_start 经由 ctx.cwd 给出；若与之不同，则据此重建
  // manager/storage，并暂停任何随 handoff 捎带进来的外部实时运行。
  let cwd = resolve(process.cwd());
  let storage = createWorkflowStorage(cwd);
  let managerOptions = buildManagerOptions(cwd, storage);

  // 进程级 handoff 槽位（不按 cwd 键控）：上一代可能绑定在 ctx.cwd 上，而本工厂
  // 只能看到 process.cwd()。认领已暂存的内容；session_start 再依真实会话项目
  // （比较 manager.getCwd() 与 ctx.cwd）决定保留或重建。
  const runtimeClaim = claimWorkflowRuntime();
  // 版本不同或来源不同（同版本双副本，另一份安装的实时运行时）的暂存内容
  // 都无法接管：暂停它，丢弃槽位，用全新构建的 manager 冷启动。
  const stranded = runtimeClaim.versionMismatch ?? runtimeClaim.foreign;
  let pausedForMismatch = stranded ? pauseStrandedWorkflowRuntime(stranded) : 0;
  if (runtimeClaim.foreign) discardWorkflowRuntime(cwd, runtimeClaim.foreign);
  const previousRuntime = runtimeClaim.compatible;

  // 当已认领的 manager 已经指向真实项目（而非仅是启动目录）时，
  // 优先采用其自身项目路径作为构造默认值。
  if (previousRuntime) {
    const claimedCwd = resolve(previousRuntime.manager.getCwd());
    if (claimedCwd !== cwd) {
      cwd = claimedCwd;
      storage = createWorkflowStorage(cwd);
      managerOptions = buildManagerOptions(cwd, storage);
    }
  }

  let manager = previousRuntime?.manager ?? new WorkflowManager({ cwd, ...managerOptions });
  if (previousRuntime) manager.reconfigureAfterReload(managerOptions);

  const getManager = () => manager;
  const getCwd = () => cwd;
  const getStorage = () => storage;

  // 只安装一次投递监听器。投递在 session_start 绑定每会话端点前是
  // fail-closed 的（没有“最新 pi 获胜”）；竞速先于绑定完成的完成事件
  // 会留下磁盘 pending 标记并在绑定时刷新。
  installResultDelivery(pi, manager, { loadSettings: () => loadWorkflowSettings({ cwd: getCwd() }) });

  const workflowTool = createWorkflowTool({
    getManager,
    getCwd,
    getStorage,
    get manager() {
      return manager;
    },
    get cwd() {
      return cwd;
    },
    get storage() {
      return storage;
    },
  });
  const workflowControlTool = createWorkflowControlTool({ getManager });
  // exposure 字段比本仓钉住的类型更新；展开写入以绕过多余属性检查。旧宿主不读这个字段。
  const deferredExposure = { exposure: "deferred" } as const;
  pi.registerTool({ ...workflowTool, ...deferredExposure });
  pi.registerTool({ ...workflowControlTool, ...deferredExposure });

  // 运行中模型要能直接控制它，不能再等一轮 tool_search；终态后若无活跃 run 则摘掉，避免粘住。
  const activateControlToolOnRunStart = (target: WorkflowManager) => {
    const name = workflowControlTool.name;
    const ensureActive = () => {
      try {
        const current = pi.getActiveTools();
        if (!current.includes(name)) {
          pi.setActiveTools([...current, name]);
        }
      } catch {
        // 宿主没有可用的活动工具集时，工具保持注册时的状态。
      }
    };
    const maybeDeactivate = () => {
      try {
        if (controlToolShouldStayActive(target.listRuns())) return;
        const current = pi.getActiveTools();
        if (!current.includes(name)) return;
        pi.setActiveTools(current.filter((n) => n !== name));
      } catch {
        // 同 ensureActive：无活动工具 API 时保持原状。
      }
    };
    target.on("started", ensureActive);
    target.on("resumed", ensureActive);
    target.on("complete", maybeDeactivate);
    target.on("error", maybeDeactivate);
    target.on("stopped", maybeDeactivate);
    target.on("deleted", maybeDeactivate);
    return () => {
      target.off("started", ensureActive);
      target.off("resumed", ensureActive);
      target.off("complete", maybeDeactivate);
      target.off("error", maybeDeactivate);
      target.off("stopped", maybeDeactivate);
      target.off("deleted", maybeDeactivate);
    };
  };
  let disposeControlToolActivation = activateControlToolOnRunStart(manager);

  let usageLimitScheduler = new UsageLimitScheduler(manager);

  pi.on("session_shutdown", (event?: { reason?: string; targetSessionFile?: string }) => {
    disposeControlToolActivation();
    usageLimitScheduler.dispose();
    // 始终先停止实时发送，以免与拆除竞争的完成事件投递给已退出的会话
    // （或在刚失效的 ctx 上抛错而丢失）。仅当目标是同一项目时，替换
    // 原因才会为下一代暂存运行时；quit/未知/跨项目则把搁浅的运行
    // 暂停到日志路径上。
    const outgoingSessionId = manager.getSessionId?.();
    suspendResultDelivery(manager);

    const reason = event?.reason;
    const runtime: WorkflowReloadRuntime = {
      cwd,
      extensionVersion: WORKFLOW_EXTENSION_VERSION,
      sourceId: WORKFLOW_EXTENSION_SOURCE_ID,
      manager,
    };

    if (reason && SESSION_REPLACEMENT_REASONS.has(reason)) {
      // 目标检查按原因而异：
      // - resume：保守关闭。仅当目标会话头部明确读出同一项目时才移交；
      //   缺失/损坏/不可读的头部绝不能让源项目的 manager 被偷偷带过去。
      // - fork：Pi 的 fork 停留在同一项目，新会话文件可能尚不存在，
      //   头部缺失不代表跨项目；仅明确读出不同 cwd 时才拒绝。
      // - reload/new：同一项目，始终移交。
      if (reason === "resume") {
        const targetCwd = sessionFileCwd(event?.targetSessionFile);
        if (targetCwd !== cwd) {
          pauseStrandedWorkflowRuntime(runtime);
          discardWorkflowRuntime(cwd, runtime);
          dropSessionDelivery(outgoingSessionId);
          return;
        }
        handoffWorkflowRuntime(runtime);
        return;
      }
      if (reason === "fork") {
        const targetCwd = sessionFileCwd(event?.targetSessionFile);
        if (targetCwd && targetCwd !== cwd) {
          pauseStrandedWorkflowRuntime(runtime);
          discardWorkflowRuntime(cwd, runtime);
          dropSessionDelivery(outgoingSessionId);
          return;
        }
        handoffWorkflowRuntime(runtime);
        return;
      }
      handoffWorkflowRuntime(runtime);
      return;
    }

    pauseStrandedWorkflowRuntime(runtime);
    discardWorkflowRuntime(cwd, runtime);
    dropSessionDelivery(outgoingSessionId);
  });

  registerWorkflowCommands(pi, getManager, {
    getStorage,
    getCwd,
  });
  registerWorkflowModelsCommand(pi);
  registerPlanMode(pi, { getManager, getCwd, getStorage });
  registerBuiltinWorkflows(pi, { getManager, getCwd, getStorage });
  registerWorkflowProgressCommands(pi);
  // 已保存项目的命令在 session_start 时注册（此时真实 ctx.cwd 已知，
  // 且任何跨项目重建都已完成）。若在工厂中注册，会在 resume 到另一项目、
  // cwd 修正之前，把源项目的描述固化进斜杠命令——且 Pi 一经注册便无法
  // 注销/替换命令的元数据。

  pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
    // 本会话的真实项目 cwd。Pi 在 /resume 到另一个项目时仍让 process.cwd()
    // 停留在启动目录；ctx.cwd 才是会话头部的项目路径。
    const sessionCwd = resolve(ctx.cwd || process.cwd());

    if (sessionCwd !== resolve(manager.getCwd())) {
      disposeControlToolActivation();
      // 跨项目：当前存活的 manager 对应错误的项目树。先暂停其上仍在运行的内容，
      // 再依据真实会话项目重建。
      const stranded: WorkflowReloadRuntime = {
        cwd: manager.getCwd(),
        extensionVersion: WORKFLOW_EXTENSION_VERSION,
        sourceId: WORKFLOW_EXTENSION_SOURCE_ID,
        manager,
      };
      const n = pauseStrandedWorkflowRuntime(stranded);
      if (n > 0) pausedForMismatch += n;

      cwd = sessionCwd;
      storage = createWorkflowStorage(cwd);
      managerOptions = buildManagerOptions(cwd, storage);
      manager = new WorkflowManager({ cwd, ...managerOptions });
      installResultDelivery(pi, manager, { loadSettings: () => loadWorkflowSettings({ cwd: getCwd() }) });
      disposeControlToolActivation = activateControlToolOnRunStart(manager);
      usageLimitScheduler.dispose();
      usageLimitScheduler = new UsageLimitScheduler(manager);
    } else if (cwd !== sessionCwd) {
      // manager 已持有该会话项目；只需对齐本地的 cwd/storage。
      cwd = sessionCwd;
      storage = createWorkflowStorage(cwd);
      managerOptions = buildManagerOptions(cwd, storage);
      manager.reconfigureAfterReload(managerOptions);
    }

    // 首次注册（以及重建后补注册仅存在于目标项目的名称）。
    // 处理器按名称从实时 storage 加载，故同一会话后续的同名保存会取到新脚本；
    // Pi 仍无法丢弃上一代遗留的仅源项目名称——这些处理器会发出通知。
    registerAllSavedWorkflows(pi, getCwd, getStorage, getManager);

    if (pausedForMismatch > 0) {
      ctx.ui.notify(
        `Paused ${pausedForMismatch} active workflow(s) that could not safely continue in this session (extension update or project switch). Resume them from /workflows when ready.`,
        "warning",
      );
      pausedForMismatch = 0;
    }

    manager.setMainModel(ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    manager.setModelRegistry(ctx.modelRegistry);

    const active = pi.getActiveTools();
    const workflowTools = [workflowTool.name, workflowControlTool.name];
    const missing = workflowToolsMissingFromActiveSet(active, workflowTools);
    if (missing.length) pi.setActiveTools([...active, ...missing]);

    // 在绑定投递前先绑定并接管，使冲刷出的完成事件带有本会话标记，
    // 并能在本会话的面板中看到。先捕获前一 id，让带 pending 的已完成
    // 运行能跨 /new、fork、switch 重新归属。
    let sessionId: string | undefined;
    try {
      sessionId = ctx.sessionManager?.getSessionId();
    } catch {
      // sessionManager 可能不可用——回退到全局历史。
    }
    const previousSessionId = manager.getSessionId?.();
    // 可选调用：复用 handoff 的旧 manager（版本相同）可能没有 getSessionId；
    // 无则回退 undefined——adopt 视为传统 handoff。
    manager.adoptLiveRunsToSession(sessionId, previousSessionId);
    manager.setSessionId(sessionId);

    // 运行时现已就绪（session_start 在 bindCore 之后触发）。仅为本会话
    // 注册会话稳定的投递端点，然后冲刷该 sessionId 的全部磁盘/内存
    // pending（并行兄弟会话绝不共享它）。
    if (sessionId) {
      bindSessionDelivery(sessionId, pi, {
        loadSettings: () => loadWorkflowSettings({ cwd: getCwd() }),
        manager,
        sessionManager: ctx.sessionManager,
      });
      if (previousSessionId && previousSessionId !== sessionId) {
        dropSessionDelivery(previousSessionId);
      }
    }

    installTaskPanel(pi, manager, ctx.ui, {
      storage,
      cwd,
      loadSettings: () => loadWorkflowSettings({ cwd: getCwd() }),
    });
  });

  // 让 mainModel 与会话中途的 /model（以及 cycle/restore）保持同步。否则
  // 回退到 mainModel 的 workflow 子代理会在进程剩余生命周期内一直使用
  // session_start 时冻结的值。
  pi.on("model_select", (event) => {
    const m = event.model;
    manager.setMainModel(m ? `${m.provider}/${m.id}` : undefined);
  });
}
