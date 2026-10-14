import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../../package.json" with { type: "json" };
import type { WorkflowManager } from "../manager/index.js";

/**
 * Pi 在进程内会话替换（`/reload`、`/new`、resume、fork）期间可能从一个扩展代际
 * 传递给下一个的实时扩展状态。（进程退出 / `quit` 不传递——见扩展的
 * session_shutdown 处理。）这里刻意保持进程本地：运行快照和日志已经提供了持久的
 * 冷启动路径，而实时管理器拥有进行中的 promise、中止控制器、事件流以及
 * 后台结果投递监听器。
 *
 * 交接是单一进程级槽位，而非按 cwd 键控的映射。Pi 一次只运行一个
 * AgentSessionRuntime，下一个工厂只知道 process.cwd()（通常是启动目录），
 * 而实时管理器可能已绑定到会话项目 cwd（ctx.cwd）。按 cwd 键控的映射会让
 * 这两条路径互相错过。单一槽位 + 认领后的项目检查才是正确的模型。
 */
export const WORKFLOW_EXTENSION_VERSION = packageJson.version;

/** 本扩展当前安装目录（bundle 后 = dist/）。识别“同一安装”的唯一身份。 */
export const WORKFLOW_EXTENSION_SOURCE_ID = dirname(fileURLToPath(import.meta.url));

export interface WorkflowReloadRuntime {
  cwd: string;
  /** 创建此管理器的包版本。仅保留完全匹配的版本。 */
  extensionVersion: string;
  /**
   * 安装身份：创建此管理器时扩展 bundle 所在目录（fileURLToPath(dirname(import.meta.url))）。
   * 认领方用它与自己安装目录比对，防止同版本双副本（如两个项目各装一份）互相认领走
   * 对方的实时管理器——只有来源相同（同一次安装）的暂存运行时才可被兼容认领。
   */
  sourceId: string;
  manager: WorkflowManager;
}

export interface WorkflowRuntimeClaim {
  /** 版本与来源均匹配：可以直接接管。 */
  compatible?: WorkflowReloadRuntime;
  /** 版本不同：交给 pauseStrandedWorkflowRuntime 走日志恢复路径。 */
  versionMismatch?: WorkflowReloadRuntime;
  /**
   * 版本相同但安装来源不同（同版本双副本，例如两个项目目录各装了一份扩展）。
   * 不能直接接管——那是另一份安装的实时运行时。调用方应将其暂停并丢弃，
   * 使用自己全新构建的管理器。
   */
  foreign?: WorkflowReloadRuntime;
}

interface HandoffSlot {
  runtime: WorkflowReloadRuntime;
  timer: ReturnType<typeof setTimeout>;
}

const RELOAD_HANDOFF_KEY = Symbol.for("pi-dynamic-workflows:reload-handoff-slot");
const RELOAD_HANDOFF_TTL_MS = 30_000;

type HandoffRoot = typeof globalThis & { [RELOAD_HANDOFF_KEY]?: HandoffSlot | null };

function isHandoffSlot(value: unknown): value is HandoffSlot {
  // 槽位键是公开 Symbol（Symbol.for），第三方扩展/脚本可污染为任意
  // 形状（例：{ runtime: 5 } 会让 clearSlot 的 clearTimeout 崩溃）。校验最小
  // 可见形状：runtime 携带 cwd/extensionVersion/manager，timer 是可清除的定时器。
  if (!value || typeof value !== "object") return false;
  const slot = value as Partial<HandoffSlot>;
  const runtime = slot.runtime as Partial<WorkflowReloadRuntime> | undefined;
  return (
    runtime !== undefined &&
    typeof runtime === "object" &&
    typeof runtime.cwd === "string" &&
    typeof runtime.extensionVersion === "string" &&
    typeof runtime.sourceId === "string" &&
    runtime.manager !== undefined &&
    typeof slot.timer === "object" &&
    slot.timer !== null &&
    typeof (slot.timer as { unref?: unknown }).unref === "function"
  );
}

function getSlot(): HandoffSlot | null {
  const value = (globalThis as HandoffRoot)[RELOAD_HANDOFF_KEY];
  return isHandoffSlot(value) ? value : null;
}

function setSlot(slot: HandoffSlot | null): void {
  (globalThis as HandoffRoot)[RELOAD_HANDOFF_KEY] = slot;
}

function clearSlot(expected?: HandoffSlot | null): void {
  const current = getSlot();
  if (expected && current !== expected) return;
  if (current) clearTimeout(current.timer);
  setSlot(null);
}

/**
 * 在 Pi 为进程内会话替换（reload / new / resume / fork）拆除旧扩展运行器之前，
 * 暂存一个实时运行时。
 *
 * 替换任何先前暂存的运行时（每个进程最多一个待处理交接）。若已暂存了不同运行时，
 * 会先暂停其实时运行——否则覆盖会取消该运行时的 TTL 却不暂停，导致进行中的工作
 * 继续烧 token。无论 process.cwd() 是否匹配会话项目 cwd，下一个工厂都通过
 * {@link claimWorkflowRuntime} 认领。
 *
 * `ttlMs` 仅由测试覆盖，生产调用方依赖默认值，使缓慢/失败的替换不会让暂存的
 * 运行时永远滞留。
 */
export function handoffWorkflowRuntime(runtime: WorkflowReloadRuntime, ttlMs: number = RELOAD_HANDOFF_TTL_MS): void {
  const previous = getSlot();
  if (previous && previous.runtime !== runtime) {
    // 覆盖不同的已暂存运行时：先暂停其实时运行。单凭 clearSlot 会取消 TTL 却不暂停
    // （过期路径是唯一的另一个暂停触发器，而我们即将 clearTimeout 它）。
    pauseStrandedWorkflowRuntime(previous.runtime);
  }
  clearSlot();
  const slot: HandoffSlot = {
    runtime,
    timer: setTimeout(() => {
      if (getSlot() !== slot) return;
      // 没有新的扩展代际认领此运行时。其中任何仍“运行中”的内容都会烧完 token
      // 并尝试投递到一个无人可达的管理器，因此将其暂停到与版本不匹配重载相同的
      // 日志恢复路径上。
      pauseStrandedWorkflowRuntime(runtime);
      setSlot(null);
    }, ttlMs),
  };
  slot.timer.unref?.();
  setSlot(slot);
}

/**
 * 认领已暂存的运行时。`cwd` 参数仅为与测试及想要在认领后断言项目身份的调用方保持
 * API 兼容而接受，槽位本身是进程级的。提供了 `cwd` 且已暂存运行时的项目路径
 * （runtime.cwd / manager.getCwd()）解析后不同时，认领依然成功——由调用方
 * （扩展工厂 / session_start）决定保留还是重建。仅当未暂存任何内容时返回 undefined。
 *
 * 版本感知认领请优先使用 {@link claimWorkflowRuntime}。
 */
export function takeWorkflowRuntime(cwd?: string): WorkflowReloadRuntime | undefined {
  const slot = getSlot();
  if (!slot) return undefined;
  // 可选的 cwd 过滤器，供测试按身份依次暂存/取用多个逻辑项目使用，省略 cwd 时取用待定内容。
  if (cwd !== undefined) {
    const want = resolve(cwd);
    const stagedCwd = resolve(slot.runtime.cwd);
    let managerCwd = stagedCwd;
    try {
      managerCwd = resolve(slot.runtime.manager.getCwd());
    } catch {
      // 无 getCwd
    }
    // 匹配条件：调用方请求暂存项目 OR 进程启动目录（工厂认领路径）OR 管理器自身的项目路径。
    const launch = resolve(process.cwd());
    if (want !== stagedCwd && want !== managerCwd && want !== launch) {
      return undefined;
    }
  }
  clearSlot(slot);
  return slot.runtime;
}

/**
 * 认领已暂存的运行时，并将其包版本与本扩展代际比较。任何包更新都回退到全新
 * 管理器，仅完全相同已安装版本内的替换才保留实时 workflow 状态（以及该管理器上的
 * 投递监听器 / 待处理队列）。
 *
 * 与 cwd 无关：工厂只知道 process.cwd()，它可能与管理器绑定的会话项目不同。
 * 项目身份由扩展在认领后检查（manager.getCwd() 与 ctx.cwd）。
 */
export function claimWorkflowRuntime(_cwd?: string): WorkflowRuntimeClaim {
  const runtime = takeWorkflowRuntime(); // process-wide slot
  if (!runtime) return {};
  if (runtime.extensionVersion !== WORKFLOW_EXTENSION_VERSION) {
    return { versionMismatch: runtime };
  }
  // 版本相同：来源也须相同（同一安装目录）才可兼容接管；来源不同的视为 foreign
  // （防御性：宁可全新构建，也不能把另一份安装的实时管理器据为己有）。
  return runtime.sourceId === WORKFLOW_EXTENSION_SOURCE_ID
    ? { compatible: runtime }
    : { foreign: runtime };
}

/**
 * 当没有兼容的管理器会携带运行继续前进时——进程退出、被替换的扩展版本、跨项目
 * 交接被拒绝，或已暂存交接过期未被认领——将运行时的实时运行移到现有日志恢复路径上。
 *
 * 枚举每个实时内存中的运行（listLiveRuns），而非会话过滤后的 listRuns() 视图——
 * 会话替换后，绑定会话 ID 不再匹配前一会话的冻结会话 ID，这些运行会被过滤掉，
 * 从而静默地继续烧 token。
 */
export function pauseStrandedWorkflowRuntime(runtime: WorkflowReloadRuntime): number {
  let paused = 0;
  let live: Array<{ runId: string; status: string }> = [];
  try {
    if (typeof runtime.manager.listLiveRuns === "function") {
      live = runtime.manager.listLiveRuns();
    } else if (typeof runtime.manager.listRuns === "function") {
      // 防御性：跨包版本边界交接过来的旧管理器。
      live = runtime.manager.listRuns().flatMap((r) => {
        const liveRun = runtime.manager.getRun(r.runId);
        return liveRun ? [liveRun] : [];
      });
    }
  } catch {
    // 测试中的桩 / 部分构造的管理器——无需暂停。
    return 0;
  }
  for (const run of live) {
    if (run.status === "running" && runtime.manager.pause(run.runId)) paused++;
  }
  return paused;
}

/**
 * 会在进程内替换扩展运行器并立即加载可认领暂存运行时的全新代际的会话关闭原因。
 * `quit` 有意缺席：进程拆除后不会有任何东西认领。
 */
export const SESSION_REPLACEMENT_REASONS = new Set(["reload", "new", "resume", "fork"]);

/**
 * 测试/清理辅助。提供 `runtime` 时，仅当它是当前暂存的运行时（身份保护）才清除，
 * 省略时清除所有暂存内容。`cwd` 在槽位模型下被忽略（为调用点兼容保留）。
 */
export function discardWorkflowRuntime(_cwd?: string, runtime?: WorkflowReloadRuntime): void {
  const slot = getSlot();
  if (!slot) return;
  if (runtime && slot.runtime !== runtime) return;
  clearSlot(slot);
}
