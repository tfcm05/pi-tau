/**
 * 已确认的提供商订阅额度耗尽会使 Run 脱离。调度器监听这一事件，解析重置提示，
 * 只在重置条件满足时以 `reattachRun` 提交受限的自动恢复票据。没有可解析的重置时间时不自动恢复。
 * 提交仍须经过 Manager 的正常恢复准入，计时器不能允许重做。
 */

import { executionSeqOf, sanitizeAutoReattachAttempts, type PersistedRunState, type RunPersistence, type RunStatus } from "../infra/persistence/run.js";
import type { WorkflowReattachOptions } from "./types.js";
import { operationFault, type LifecycleResult } from "./lifecycle.js";

/** 调度器依赖的最小接口集合，由 WorkflowManager 实现。 */
export interface SchedulableWorkflowManager {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  listAllRuns(): PersistedRunState[];
  reattachRun(runId: string, options?: Pick<WorkflowReattachOptions, "automatic" | "replayPolicy" | "maxAgents">): Promise<LifecycleResult>;
  getPersistence(): RunPersistence;
  /**
   * 经管理器记录自动恢复的退避计数，使下一次管理器持久化时带上它。直接调用裸的
   * `persistence.save` 会被 writeRunToDisk 抹掉。
   */
  recordAutoReattachAttempts(runId: string, attempts: number, waitSeq?: number): void;
}

/** 不透明计时器句柄，让测试可注入假时钟/计时器。 */
export type TimerHandle = unknown;

export interface UsageLimitSchedulerOptions {
  /** 可注入时钟（默认 Date.now）。 */
  now?: () => number;
  /** 可注入计时器调度器（默认 setTimeout）。 */
  setTimer?: (fn: () => void, ms: number) => TimerHandle;
  /** 可注入计时器取消器（默认 clearTimeout）。 */
  clearTimer?: (handle: TimerHandle) => void;
  /** 放弃前每个暂停周期的最大自动恢复尝试次数。默认 5。 */
  maxAttempts?: number;
  /** 延迟下限，启动不会早于该值。默认 60_000，即 1 分钟。 */
  minDelayMs?: number;
  /** 延迟上限，退避到达该值后不再增加。默认 6 小时。 */
  maxDelayMs?: number;
  /**
   * 施加到每个启动延迟上的抖动比例（默认 0.1，即 ±10%），避免被同一配额事件暂停的
   * 运行在同一批计时器上同时恢复。测试中可设为 0 以获得确定性。
   */
  jitterRatio?: number;
  /** 可注入的抖动随机源（默认 Math.random）。 */
  random?: () => number;
  /**
   * 连续被拒绝恢复的次数上限（默认 10）。被拒绝的 resume() 不算真正的尝试（租约在他处、
   * 结构性拒绝），但无限轮询会让该运行长期处于无退避的 60 秒循环。
   */
  maxRefusals?: number;
  /** 诊断接收器，默认使用 console.warn，不会向调用方抛出异常。 */
  onDiagnostic?: (message: string, detail?: unknown) => void;
}

interface RunState {
  /** 此暂停周期已进行（或已启动）的自动恢复尝试次数。 */
  attempts: number;
  executionSeq: number;
  resetHint?: string;
  resetNotBefore?: number;
  /** 连续 resume() 拒绝次数（结构性，非真正尝试）——单独封顶。 */
  refusals?: number;
  /** 当前已启动的计时器，若有。 */
  timer?: TimerHandle;
  /** 达到尝试上限时置位，让放弃诊断只记录一次。 */
  gaveUp?: boolean;
}

const DEFAULT_MAX_REFUSALS = 10;

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_MIN_DELAY_MS = 60_000;
const DEFAULT_MAX_DELAY_MS = 6 * 60 * 60 * 1000;

/**
 * 尽量把提供商面向用户的重置提示（例如 "Resets in ~3h"、"resets in 5m"、"in 90s" 与
 * "1h30m"）解析为毫秒。解析时累加每组数字与单位，因此 "1h30m" 这类组合也能处理。找不到可识别
 * 内容时返回 undefined，此时调用方应使用固定延迟，不要凭猜测取值。
 */
export function parseResetHintMs(hint?: string, nowMs: number = Date.now()): number | undefined {
  if (!hint) return undefined;
  // 提供商真实会发的绝对时间形式，如 "It will reset at 2026-09-17
  // 13:20:54 +0800 CST"（Ark/Codex 配额消息）或 "Try again at 3:20 PM"。
  const absoluteIso =
    /(?:resets?|resetting|try again)\s+(?:at|on)\s+(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:[+-]\d{2}:?\d{2}|Z))?)/i.exec(
      hint,
    );
  if (absoluteIso) {
    // 规范化给 Date.parse：单个 T 分隔符、偏移前不留空白、裸 Z 保留
    // （去掉它会把 UTC 静默重解释为本地时间）。
    const canonical = absoluteIso[1]
      .replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2})/, "$1T$2")
      .replace(/\s+([+-]\d{2}:?\d{2}|Z)$/i, "$1");
    const ts = Date.parse(canonical);
    // 匹配到绝对时间却解析失败时绝不能落到相对量扫描——消息里无关的
    // 数量（"Retry-After: 600 seconds"）会被当成答案返回，而非回退。
    return Number.isFinite(ts) ? Math.max(0, ts - nowMs) : undefined;
  }
  const absoluteClock = /(?:resets?|resetting|try again)\s+at\s+(\d{1,2}):(\d{2})\s*([AP]M)\b/i.exec(hint);
  if (absoluteClock) {
    const clockHour = Number.parseInt(absoluteClock[1], 10);
    const minute = Number.parseInt(absoluteClock[2], 10);
    if (clockHour < 1 || clockHour > 12 || minute > 59) return undefined;
    let hour = clockHour % 12;
    if (absoluteClock[3].toUpperCase() === "PM") hour += 12;
    const target = new Date(nowMs);
    target.setHours(hour, minute, 0, 0);
    // 提示中别处的显式日期（"… at 3:20 PM on 2026-09-20"）钉住那一天；
    // 否则仅当该时间明确已过才滚到明天（按分钟截断的提示在同一分钟
    // 内送达时绝不能滚一整天）。
    const explicitDate = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(hint);
    if (explicitDate) {
      target.setFullYear(
        Number.parseInt(explicitDate[1], 10),
        Number.parseInt(explicitDate[2], 10) - 1,
        Number.parseInt(explicitDate[3], 10),
      );
    } else if (target.getTime() + 60_000 <= nowMs) {
      target.setDate(target.getDate() + 1);
    }
    return Math.max(0, target.getTime() - nowMs);
  }
  // 不用尾随 \b："1h30m" 这类组合的单位字母后紧跟数字（数字是单词字符），
  // \b 无法在该处匹配，对另一字母的负向前瞻才是正确边界——仍阻止
  // "hours" 在单词中间被部分匹配成裸 "h"，同时允许单位紧跟下一对。
  const re = /(\d+(?:\.\d+)?)\s*(weeks?|w|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
  let match: RegExpExecArray | null;
  let totalMs = 0;
  let found = false;
  // biome-ignore lint/suspicious/noAssignInExpressions: 标准的正则执行循环
  while ((match = re.exec(hint)) !== null) {
    const value = Number.parseFloat(match[1]);
    if (!Number.isFinite(value)) continue;
    const unit = match[2].toLowerCase();
    found = true;
    if (unit.startsWith("w")) totalMs += value * 7 * 86_400_000;
    else if (unit.startsWith("d")) totalMs += value * 86_400_000;
    else if (unit.startsWith("h")) totalMs += value * 3_600_000;
    else if (unit.startsWith("m")) totalMs += value * 60_000;
    else if (unit.startsWith("s")) totalMs += value * 1_000;
  }
  return found ? totalMs : undefined;
}

export interface AutoReattachDelayParams {
  /** 自本次配额等待起，到可解析的重置时间为止的毫秒数。 */
  resetDelayMs: number;
  /** 在 min/max 钳制**之前**施加的抖动比例（默认 0 = 不抖动）。 */
  jitterRatio?: number;
  /** 抖动的随机源（默认 Math.random）。 */
  random?: () => number;
  /** 正在启动的本次暂停的 1 起始尝试号。 */
  attempts: number;
  /** 自暂停开始以来已流逝的毫秒数（活动暂停为 0）。 */
  elapsedMs: number;
  minDelayMs: number;
  maxDelayMs: number;
}

/**
 * 计算启动延迟：先算出经过钳制与抖动处理的延迟，再减去自这次暂停以来已经流逝的时间。
 *
 * 若先减去流逝时间再做退避，流逝量会被一并乘倍；若在钳制之前减，每次重启都会重新等待一个
 * 已经达到上限的延迟。指数上的防御性上限确保异常大的尝试次数不会在到达上限之前造成乘法溢出。
 */
export function computeAutoReattachDelayMs(params: AutoReattachDelayParams): number {
  const exponent = Math.min(Math.max(params.attempts - 1, 0), 30);
  const backoff = params.resetDelayMs * 2 ** exponent;
  // 抖动在钳制之前施加，因此文档承诺的 minDelayMs 下限与 maxDelayMs 上限对最终
  // 启动延迟仍然成立。
  const jr = params.jitterRatio ?? 0;
  const rand = params.random ?? Math.random;
  const jittered = jr > 0 ? backoff * (1 - jr + rand() * 2 * jr) : backoff;
  const clamped = Math.min(params.maxDelayMs, Math.max(params.minDelayMs, jittered));
  // 钳到上限的延迟对被同一配额事件暂停的每个运行都相同，形成羊群效应。抖动后的值一旦
  // 触及上限（恰好等于上限也算，其抖动上半支否则会堆成点质量），就只向下铺开，在保持
  // 上限不变的同时让各次启动去相关：触顶时再取第二个随机样本，未触顶的启动只取一个。
  const initialDelay =
    jr > 0 && jittered >= params.maxDelayMs
      ? Math.max(params.minDelayMs, Math.round(params.maxDelayMs * (1 - jr * rand())))
      : Math.round(clamped);
  return Math.max(params.minDelayMs, Math.round(initialDelay - Math.max(0, params.elapsedMs)));
}

/**
 * 订阅 WorkflowManager 的用量限制暂停，在配额很可能已恢复后自动恢复符合条件的运行。
 *
 * 采用事件驱动的「触发后观察」模型：一次尝试在运行进入 usage_limit 暂停时消耗，来源可以
 * 是实时的 "detached" 事件，也可以是冷启动时对已暂停运行的一次性处理；仅在触发恢复时不会
 * 消耗尝试。计时器触发时提交 reattach 请求：仅租约繁忙或仍在结算会短暂轮询，
 * 不增加尝试次数；确认需求或故障不会自动重试。执行体被接纳后，让后续的 "detached"、
 * "complete"、"error" 等事件驱动下一次状态转换，
 * 或 "stopped" 时清理计时器。
 */
export class UsageLimitScheduler {
  private readonly manager: SchedulableWorkflowManager;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly maxAttempts: number;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private readonly maxRefusals: number;
  private readonly diagnostic: (message: string, detail?: unknown) => void;

  private readonly state = new Map<string, RunState>();
  private disposed = false;
  /**
   * 本调度器正在自动恢复的运行，即自身计时器已经触发。用于区分自动恢复与手动恢复产生
   * 的 "reattached" 事件：自动恢复必须保留退避计数器（它本身就是退避），手动恢复则重置。
   */
  private readonly autoResumingRunIds = new Set<string>();

  private readonly onPaused = (event: { runId?: string; reason?: string; resetHint?: string }): void => {
    this.safe(() => this.handlePaused(event));
  };
  private readonly onTerminal = (event: { runId?: string }): void => {
    this.safe(() => this.cleanup(event?.runId));
  };
  private readonly onReattached = (event: { runId?: string }): void => {
    this.safe(() => this.handleResumed(event));
  };

  constructor(manager: SchedulableWorkflowManager, options: UsageLimitSchedulerOptions = {}) {
    this.manager = manager;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.jitterRatio = options.jitterRatio ?? 0.1;
    this.random = options.random ?? Math.random;
    this.maxRefusals = options.maxRefusals ?? DEFAULT_MAX_REFUSALS;
    this.diagnostic =
      options.onDiagnostic ??
      ((message, detail) => {
        console.warn(message, detail ?? "");
      });

    this.manager.on("detached", this.onPaused);
    this.manager.on("reattached", this.onReattached);
    this.manager.on("complete", this.onTerminal);
    this.manager.on("error", this.onTerminal);
    this.manager.on("stopped", this.onTerminal);

    // 冷启动重新启动：拾取在本进程（以及本调度器实例）存在之前
    // 就已因 usage_limit 暂停的运行。
    this.safe(() => this.coldStartRearm());
  }

  /** 清除全部已启动计时器并取消订阅管理器。幂等。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.manager.off("detached", this.onPaused);
    this.manager.off("reattached", this.onReattached);
    this.manager.off("complete", this.onTerminal);
    this.manager.off("error", this.onTerminal);
    this.manager.off("stopped", this.onTerminal);
    for (const entry of this.state.values()) {
      if (entry.timer !== undefined) this.clearTimer(entry.timer);
    }
    this.state.clear();
  }

  /** 测试/诊断辅助：某运行跟踪的内存中尝试计数，若有。 */
  getAttemptCount(runId: string): number | undefined {
    return this.state.get(runId)?.attempts;
  }

  /** 测试/诊断辅助：某运行当前是否已启动恢复计时器。 */
  hasArmedTimer(runId: string): boolean {
    return this.state.get(runId)?.timer !== undefined;
  }

  // ---- event handlers -----------------------------------------------------

  private handlePaused(event: { runId?: string; reason?: string; resetHint?: string }): void {
    if (this.disposed || !event?.runId) return;
    if (event.reason === "recovery_confirmation") return this.cleanup(event.runId);
    if (event.reason !== "usage_limit") return;
    const runId = event.runId;

    // 管理器先提交等待事实再发事件；使用事件携带的最新 resetHint，并以记录校验代际。
    const persisted = this.safeLoad(runId);
    if (persisted?.autoReattach === false) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: autoReattach is disabled for this run, not arming`);
      return;
    }

    // 持久化计数也要校验（损坏/外来 JSON）：非法值会绕过放弃上限，
    // 并产出 NaN 的定时器延迟。
    const priorAttempts =
      this.state.get(runId)?.attempts ?? sanitizeAutoReattachAttempts(persisted?.autoReattachAttempts) ?? 0;
    // arm() 的两条路径都整体覆写 RunState，因此上一暂停周期留下的
    // 拒绝计数天然被重置。
    this.arm(runId, {
      executionSeq: persisted ? executionSeqOf(persisted) : 0,
      attempts: priorAttempts + 1,
      resetHint: event.resetHint ?? persisted?.resetHint,
      elapsedMs: 0,
    });
  }

  private cleanup(runId?: string): void {
    if (!runId) return;
    const entry = this.state.get(runId);
    if (entry?.timer !== undefined) this.clearTimer(entry.timer);
    this.state.delete(runId);
  }

  /**
   * 某运行被恢复。若由本进程恢复（自动恢复计时器触发），保留退避
   * 计数器——序列正在做本职工作，还要能达上限。若是人类恢复的
   * （经 /workflows），视为有意的全新开始：丢弃内存中的放弃状态并重置
   * 持久化计数器，让之后的暂停从第 1 次尝试重新进入正常退避，
   * 而非永远保持静默放弃。
   */
  private handleResumed(event: { runId?: string }): void {
    if (this.disposed || !event?.runId) return;
    if (this.autoResumingRunIds.has(event.runId)) return;
    this.cleanup(event.runId);
    this.persistAttempts(event.runId, 0);
  }

  private coldStartRearm(): void {
    const runs = this.manager.listAllRuns();
    for (const run of runs) {
      if (run.status !== "detached" || run.pauseReason !== "usage_limit") continue;
      if (run.autoReattach === false) continue;
      if (this.state.has(run.runId)) continue;

      // 同样的校验：损坏/外来值（NaN、字符串、负数）会绕过放弃上限，并产出 NaN 延迟。
      const priorAttempts = sanitizeAutoReattachAttempts(run.autoReattachAttempts) ?? 0;
      // 持久化值越过上限即是冻结的放弃哨兵（maxAttempts + 1，见 arm()）：
      // 该运行在重启**之前**就已放弃——静默跳过，而不是每次冷启动都重新
      // 记录放弃诊断（在不漂移重装下保留）。
      if (priorAttempts > this.maxAttempts) continue;
      const updatedAtMs = Date.parse(run.updatedAt);
      const elapsedMs = Number.isFinite(updatedAtMs) ? Math.max(0, this.now() - updatedAtMs) : 0;
      // 重装的是**已计数**的那次尝试，而非下一次：计数器在启动计时器时
      // 就已持久化，进程死亡意味着那次已启动的尝试从未触发。每次构造都
      // 加一会把放弃预算烧在纯粹的重启上（/new、/resume、第二个窗口），
      // 而任何真实重试都未发生。
      this.arm(run.runId, {
        executionSeq: executionSeqOf(run),
        attempts: Math.max(priorAttempts, 1),
        resetHint: run.resetHint,
        elapsedMs,
      });
    }
  }

  // ---- arming / firing ------------------------------------------------------

  private arm(runId: string, params: { executionSeq: number; attempts: number; resetHint?: string; elapsedMs: number }): void {
    const existing = this.state.get(runId);
    if (existing?.timer !== undefined) this.clearTimer(existing.timer);

    if (params.attempts > this.maxAttempts) {
      const alreadyLogged = existing?.gaveUp === true;
      // 将计数器冻结在单一哨兵值（maxAttempts + 1），而不是存储原始的溢出值。
      // coldStartRearm() 读取持久化计数并在每次重启时加 1；若不设上限，已放弃运行的计数器
      // 会跨冷启动无界增长（6、7、8……最终给出「giving up after 23」这类提示）。加上上限后
      // 持久化值幂等：重启已放弃的运行只会重写同一个 6。
      const frozen = this.maxAttempts + 1;
      this.state.set(runId, { executionSeq: params.executionSeq, attempts: frozen, gaveUp: true });
      this.persistAttempts(runId, frozen, params.executionSeq);
      // 每次跨越只记录一次放弃。进程内由 gaveUp 标志守护，跨重启时新
      // 调度器没有记忆，因此当本次启动只是在重新放弃一个已达上限的运行
      // （params.attempts 已越过哨兵值，即先前 ≥ frozen）时也抑制。
      if (!alreadyLogged && params.attempts <= frozen) {
        this.diagnostic(
          `[usage-limit-scheduler] ${runId}: giving up after ${this.maxAttempts} auto-resume attempt(s) ` +
            `(max ${this.maxAttempts}); leaving paused for manual resume`,
        );
      }
      return;
    }

    // nowMs 锚定在**暂停时刻**（now - elapsed），而非启动时刻：绝对时间
    // 提示解析为 (resetTime - anchor)，随后的流逝减法才得出真实剩余
    // (resetTime - now)。锚在启动时刻会在冷启动路径上重复减去 elapsedMs。
    const anchorMs = this.now() - params.elapsedMs;
    const resetDelay = parseResetHintMs(params.resetHint, anchorMs);
    if (resetDelay === undefined || !Number.isFinite(resetDelay)) {
      this.cleanup(runId);
      return; // no evidence for automated wake-up; leave manual reattach available
    }
    const delay = computeAutoReattachDelayMs({
      resetDelayMs: resetDelay,
      attempts: params.attempts,
      elapsedMs: params.elapsedMs,
      minDelayMs: this.minDelayMs,
      maxDelayMs: this.maxDelayMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    });

    const entry: RunState = { executionSeq: params.executionSeq, attempts: params.attempts,
      resetHint: params.resetHint, resetNotBefore: anchorMs + resetDelay };
    this.state.set(runId, entry);
    entry.timer = this.setTimer(() => this.safe(() => this.onTimerFire(runId, entry)), delay);
    this.persistAttempts(runId, params.attempts, params.executionSeq);
  }

  private async onTimerFire(runId: string, entry: RunState): Promise<void> {
    if (this.disposed || this.state.get(runId) !== entry || entry.gaveUp) return;
    entry.timer = undefined;
    const waiting = this.safeLoad(runId);
    if (!waiting || executionSeqOf(waiting) !== entry.executionSeq || waiting.status !== "detached" ||
        waiting.pauseReason !== "usage_limit" || waiting.autoReattach === false || waiting.resetHint !== entry.resetHint) {
      this.cleanup(runId);
      return;
    }
    const remaining = (entry.resetNotBefore ?? 0) - this.now();
    if (remaining > 0) {
      // 经过上限钳制与抖动的计时器可能提前醒来。这次醒来只是一次检查，不是派发许可。
      entry.timer = this.setTimer(() => this.safe(() => this.onTimerFire(runId, entry)),
        Math.max(this.minDelayMs, Math.min(this.maxDelayMs, remaining)));
      return;
    }

    const persistedAttempts = sanitizeAutoReattachAttempts(waiting.autoReattachAttempts) ?? 0;
    if (persistedAttempts > entry.attempts) {
      this.cleanup(runId);
      return;
    }
    if (persistedAttempts < entry.attempts) this.persistAttempts(runId, entry.attempts, entry.executionSeq);
    let operation: LifecycleResult;
    // reattachRun 在返回前发布接纳事件；避免把本进程的调度误认为手动重建。
    this.autoResumingRunIds.add(runId);
    try {
      operation = await this.manager.reattachRun(runId, {
        automatic: { executionSeq: entry.executionSeq, attempts: entry.attempts, maxAttempts: this.maxAttempts },
      });
    } catch (err) {
      operation = operationFault(err, "unknown");
    } finally {
      this.autoResumingRunIds.delete(runId);
    }
    if (this.disposed || this.state.get(runId) !== entry) return;

    if (operation.kind === "accepted") {
      // 此处不再消耗或推进任何状态——若此运行再次撞墙，现有 "detached"
      // 订阅会（以退避）重启，而 "complete"/"error"/"stopped" 会在
      // 任何终端结果上清理。
      return;
    }

    // fault 可能已经提交，因此绝不盲目重试。只有短暂的租约/结算拒绝
    // 才可以继续轮询，而且不会延长原有的这一轮等待。
    if (operation.kind !== "rejected" || (operation.reason !== "LEASE_BUSY" && operation.reason !== "SETTLING")) {
      if (operation.kind === "fault") this.diagnostic(`[usage-limit-scheduler] ${runId}: reattach fault`, operation.error);
      this.cleanup(runId);
      return;
    }
    const status = this.safeStatus(runId);
    if (status === undefined || status === "completed" || status === "aborted") {
      this.cleanup(runId);
      return;
    }

    const current = this.state.get(runId) ?? entry;
    // 拒绝不算尝试（bug (a)——不消耗退避预算），但也不能永远轮询：
    // 给连续拒绝封顶——否则租约被另一窗口持有就意味着
    // 该运行余生都是无退避的 60s 轮询）。
    const refusals = (current.refusals ?? 0) + 1;
    if (refusals > this.maxRefusals) {
      this.diagnostic(
        `[usage-limit-scheduler] ${runId}: giving up after ${refusals} refused auto-resume poll(s); leaving paused for manual resume`,
      );
      this.cleanup(runId);
      return;
    }
    entry.refusals = refusals;
    entry.timer = this.setTimer(() => this.safe(() => this.onTimerFire(runId, entry)), this.minDelayMs);
  }

  // ---- helpers --------------------------------------------------------------

  private safeLoad(runId: string): PersistedRunState | undefined {
    try {
      // 调度只需要路由标量与恢复计数：预览视图不加载完整历史。
      const persistence = this.manager.getPersistence();
      return persistence.loadPreview(runId) ?? undefined;
    } catch (err) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: persistence load failed`, err);
      return undefined;
    }
  }

  private safeStatus(runId: string): RunStatus | undefined {
    try {
      return this.manager.listAllRuns().find((r) => r.runId === runId)?.status;
    } catch (err) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: listAllRuns() failed`, err);
      return undefined;
    }
  }

  /**
   * 尽力持久化内存中的尝试计数器，让崩溃后的冷启动可近似恢复退避序列而非重来。
   * 走**管理器**（该字段的拥有者）：活运行设置 ManagedRun.autoReattachAttempts，
   * 于是之后每次 writeRunToDisk 都带着它；只有盘上记录时，在租约下合并。
   *
   * 同步是安全的：管理器写入在进程内是原子的，而且紧随此事件的暂停结算写入
   * 会读到那个活字段。过去这里推迟到微任务、并由调度器**直接** persistence.save
   * ——那是条旁路，下一次 writeRunToDisk 会把字段抹掉。
   *
   * 该方案在跨进程崩溃下本质仍有竞争（见类文档），它是尽力的持久性辅助，
   * 而非实时（内存）路径的正确性要求。
   */
  private persistAttempts(runId: string, attempts: number, waitSeq?: number): void {
    if (this.disposed) return;
    try {
      this.manager.recordAutoReattachAttempts(runId, attempts, waitSeq);
    } catch (err) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: failed to persist autoReattachAttempts`, err);
    }
  }

  private safe(fn: () => void | Promise<void>): void {
    try {
      const result = fn();
      if (result && typeof (result as Promise<void>).catch === "function") {
        (result as Promise<void>).catch((err: unknown) => {
          this.diagnostic("[usage-limit-scheduler] async handler error", err);
        });
      }
    } catch (err) {
      this.diagnostic("[usage-limit-scheduler] handler error", err);
    }
  }
}
