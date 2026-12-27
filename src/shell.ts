/**
 * 薄壳：宿主补丁延后到 bind；工厂只挂 deferred 工具/斜杠桩与
 * session_start → idle hydrate。禁止在此静态求值 WorkflowManager / UI / agents / parse / acorn。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TObject } from "typebox";
import { sessionFileCwd } from "./session-file-cwd.js";

export { sessionFileCwd };

type HostModule = typeof import("@earendil-works/pi-coding-agent");
type CoreModule = typeof import("./pi-extension.js");
type ShutdownEvent = { reason?: string; targetSessionFile?: string };

let hostModule: HostModule | undefined;

/** 扩展入口（src/extension-entry.ts → dist/index.js）注入宿主 SDK 副本，供 hydrate/bind 时安装补丁。 */
export function setHostModule(host: HostModule): void {
  hostModule = host;
}

/**
 * 桩工具的参数 schema。`parameters` 声明为 TypeBox 的 `TSchema`，而此处只需要一个
 * 「接受任意对象」的空 schema——真正的参数校验发生在 hydrate 之后，由绑定的
 * 真工具用完整 schema 完成。
 *
 * 所以这里给纯 JSON 字面量，不 import `typebox` 的运行时：`Type.Object` 只是往
 * 同形状的字面量上补纯类型标记，运行时不读。而 `typebox` 本体加载约 186ms，占
 * 薄壳图总耗时（约 198ms）的 94%——薄壳的全部意义就是把冷启动压到最短，为一个
 * 空对象 schema 拉进整个库是本末倒置。
 *
 * 断言是唯一的破例点：`TSchema` 的形状里带 `~kind` 等纯类型字段，字面量无法凭空
 * 提供。代价局限在这一行，与「用 any 覆盖整块业务逻辑」是两回事。改这里请先重跑
 * `node --cpu-prof` 证实薄壳图仍不含 typebox。
 */
const STUB_PARAMS = Object.freeze({
  type: "object",
  properties: {},
  additionalProperties: true,
}) as unknown as TObject;

/** 运行时指向 dist/workflow.js（与本壳同目录）；勿写成可被打包器内联的源码路径。 */
function coreSpecifier(): string {
  return new URL("./workflow.js", import.meta.url).href;
}

export default function extension(pi: ExtensionAPI): void {
  let bootPromise: Promise<CoreModule> | undefined;
  let booted = false;
  let coldGoalStart: ReturnType<CoreModule["bindExtension"]> | undefined;
  let pendingStart: { event: unknown; ctx: ExtensionContext } | undefined;
  /** shutdown 先于 idle/bind 到达时置位，阻止迟到的 hydrate 认领 handoff / 重放 start。 */
  let sessionTornDown = false;
  let lastShutdownEvent: ShutdownEvent | undefined;
  let shutdownApplied = false;
  /** 仅冷启动会话代的标号：迟到的旧代 shutdown 不得拆掉后开始的新一代会话。 */
  let sessionEpoch = 0;

  const applyShutdownOnce = (core: CoreModule | undefined, event: ShutdownEvent | undefined): void => {
    if (!core || shutdownApplied) return;
    shutdownApplied = true;
    core.applySessionShutdown(event);
  };

  const ensureBoot = (): Promise<CoreModule> => {
    if (!bootPromise) {
      bootPromise = (async () => {
        try {
          const core = (await import(coreSpecifier())) as CoreModule;
          const host = hostModule;
          if (!host) {
            throw new Error("pi-tau shell: host module not set before hydrate");
          }
          // 竞速：import 期间已 teardown → 不 bind、不 claim；清空 promise 以便下次 start 重试。
          if (sessionTornDown) {
            bootPromise = undefined;
            return core;
          }
          core.installHostCreateAgentSession(host.createAgentSession, host);
          core.installHostSessionCapture(host.AgentSession);
          coldGoalStart = core.bindExtension(pi);
          booted = true;
          return core;
        } catch (err) {
          // 拒绝后必须可重试；粘住 rejected promise 会让同实例永久失败。
          bootPromise = undefined;
          booted = false;
          throw err;
        }
      })();
    }
    return bootPromise.then((core) => {
      if (!sessionTornDown && pendingStart) {
        const start = pendingStart;
        pendingStart = undefined;
        core.applySessionStart(start.event, start.ctx);
      }
      return core;
    });
  };

  const hydrateAfterIdle = (): void => {
    const epoch = sessionEpoch;
    setImmediate(() => {
      // shutdown 已取消 pendingStart 时，勿再 ensureBoot（避免误 claim handoff）。
      if (sessionTornDown && !pendingStart) {
        return;
      }
      void ensureBoot()
        .then((core) => {
          if (sessionTornDown && epoch === sessionEpoch) {
            applyShutdownOnce(core, lastShutdownEvent);
            return;
          }
        })
        .catch((err) => {
          if (sessionTornDown || epoch !== sessionEpoch) return;
          const message = err instanceof Error ? err.message : String(err);
          try {
            pi.sendMessage?.(
              {
                customType: "workflow-hydrate-error",
                content: `Workflow extension failed to hydrate: ${message}`,
                display: true,
              },
              { triggerTurn: false },
            );
          } catch {
            // 启动早期 runtime 可能未就绪；下次工具/斜杠调用会再抛。
          }
        });
    });
  };

  // SDK 调用方可能在 idle 前立即发出首轮请求。先恢复本分支 Goal 和工具权限，
  // 再让 Pi 冻结发往模型的工具集；正常冷启动仍不阻塞 session_start。
  pi.on("before_agent_start", async (_event, ctx) => {
    if (booted || !pendingStart) return;
    await ensureBoot();
    // Pi 在 emit 前冻结 handler 列表；本轮不会再次调用刚注册的 Goal hook。
    if (!sessionTornDown) return coldGoalStart?.(ctx);
  });

  const deferredExposure = { exposure: "deferred" } as const;

  pi.registerTool({
    name: "workflow",
    label: "Workflow",
    description:
      "Execute layer: run a saved/builtin workflow by name, resume, or (headless) inline script. Hydrates on first use if still cold.",
    parameters: STUB_PARAMS,
    ...deferredExposure,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const core = await ensureBoot();
      const tools = core.getBoundWorkflowTools();
      if (!tools) throw new Error("workflow tool not bound after hydrate");
      return tools.workflow.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  pi.registerTool({
    name: "workflow_control",
    label: "Workflow Control",
    description: "List/status/logs/stop/recover/delete/save workflow runs. Hydrates on first use if still cold.",
    parameters: STUB_PARAMS,
    ...deferredExposure,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const core = await ensureBoot();
      const tools = core.getBoundWorkflowTools();
      if (!tools) throw new Error("workflow_control tool not bound after hydrate");
      return tools.control.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const stubSlash = (name: string, description: string) => {
    pi.registerCommand(name, {
      description,
      async handler(args, ctx) {
        const core = await ensureBoot();
        await core.forwardSlashHandler(name, args, ctx);
      },
    });
  };

  stubSlash(
    "workflows",
    "查看、停止与设置 Workflow 运行（冷启后自动就绪）",
  );
  stubSlash("goal", "目标：设计、实施并验证（冷启后自动就绪）");
  stubSlash("sandbox", "当前会话沙箱策略：/sandbox [off | on | subprocess | container | key=value ...]（冷启后自动就绪）");
  stubSlash("permission", "当前会话 permission 临时全开：/permission [bash | tool [<name>] | status | off]（冷启后自动就绪）");
  stubSlash("worktree", "查看、清理或合并保留的隔离 worktree（冷启后自动就绪）");

  // 不 await 在冷 session_start 上；首帧后 / idle 再拉重图。
  // 已 hydrate 后本 handler 让路，由 bindExtension 注册的真 handler 处理后续会话。
  pi.on("session_start", (event: unknown, ctx: ExtensionContext) => {
    if (booted) return;
    sessionEpoch++;
    sessionTornDown = false;
    lastShutdownEvent = undefined;
    shutdownApplied = false;
    pendingStart = { event, ctx };
    hydrateAfterIdle();
  });

  // emit 会 slice handlers 快照。若 shutdown 时尚未 booted，核心 handler 不在快照里：
  // 等 hydrate 完成后手动 applySessionShutdown。已 booted 则核心 handler 已在快照中。
  // 即便尚无 bootPromise，也必须取消 pendingStart / 置 teardown，否则迟到的
  // idle 会 bind（claim handoff）并 applySessionStart 打到已拆除会话。
  pi.on("session_shutdown", async (event?: ShutdownEvent) => {
    if (booted) return;
    const epoch = sessionEpoch;
    pendingStart = undefined;
    sessionTornDown = true;
    lastShutdownEvent = event;
    if (!bootPromise) return;
    const core = await bootPromise.catch(() => undefined);
    // 等待 import 期间新一代 session_start 已开始时，这个旧代的 shutdown 必须作废。
    if (sessionTornDown && epoch === sessionEpoch) applyShutdownOnce(core, lastShutdownEvent);
  });
}
