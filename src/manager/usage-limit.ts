/**
 * 提供商用量限制导致暂停后，自动 resume 这些运行。
 *
 * 命中提供商配额/用量限制时（见 errors.ts 的 PROVIDER_USAGE_LIMIT、
 * manager/ 的 executeRun() catch 块），工作流运行暂停而非失败。
 * 放任不管只会停在原地，直到有人运行 /workflows 点击恢复。本模块监听
 * 管理器的公开事件流，对符合自动恢复条件的运行，一旦配额很可能已恢复，
 * 就启动计时器调用 manager.resume()；若再次撞上限则指数退避，并设硬性
 * 尝试上限，不会无限重试。
 *
 * 特意保持独立：只使用 WorkflowManager 的公开接口（on/off、listAllRuns、
 * resume、getPersistence），与管理器/持久化内部解耦，拥有自己的计时器与
 * 跟踪记录（内存中，尽可能持久化）——不依赖 manager.stop()，后者只作用于
 * 内存中的运行。
 */

import { sanitizeAutoResumeAttempts, type PersistedRunState, type RunPersistence, type RunStatus } from "../infra/persistence/run.js";

/** 本调度器依赖的狭小表面——由 WorkflowManager 满足。 */
export interface SchedulableWorkflowManager {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  listAllRuns(): PersistedRunState[];
  resume(runId: string): Promise<boolean>;
  getPersistence(): RunPersistence;
  /**
   * **经管理器**记录自动恢复退避计数，让下一次管理器持久化带上它——
   * 裸的 `persistence.save` 旁路会被 writeRunToDisk 抹掉。
   */
  recordAutoResumeAttempts(runId: string, attempts: number): void;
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
  /** 延迟下限——绝不早于此启动。默认 60_000（1 分钟）。 */
  minDelayMs?: number;
  /** 解析不出提供商 resetHint 时使用的延迟。默认 300_000（5 分钟）。 */
  fallbackDelayMs?: number;
  /** 延迟上限——退避在此封顶。默认 6 小时。 */
  maxDelayMs?: number;
  /**
   * 作用于每个已启动延迟的抖动比例（默认 0.1 = ±10%）：被同一配额事件
   * 暂停的运行，否则会在同一批计时器里齐刷刷自动恢复。
   * 测试可设 0 获得确定性。
   */
  jitterRatio?: number;
  /** 可注入的抖动随机源（默认 Math.random）。 */
  random?: () => number;
  /**
   * 连续被拒绝恢复的重装上限（默认 10）：被拒绝的 resume() 不算真正的
   * 尝试（租约在他处、结构性拒绝），但无限轮询会让该运行终身处于
   * 无退避的 60s 循环。
   */
  maxRefusals?: number;
  /** 诊断接收器，默认 console.warn。绝不向调用方抛出。 */
  onDiagnostic?: (message: string, detail?: unknown) => void;
}

interface RunState {
  /** 此暂停周期已进行（或已启动）的自动恢复尝试次数。 */
  attempts: number;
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
const DEFAULT_FALLBACK_DELAY_MS = 300_000;
const DEFAULT_MAX_DELAY_MS = 6 * 60 * 60 * 1000;

/**
 * 尽力把提供商面向人类的重置提示（"Resets in ~3h"、"resets in 5m"、
 * "in 90s"、"1h30m"）解析为毫秒。累加每个 (number, unit) 对，
 * "1h30m" 这类组合自然可行。找不到可识别内容时返回 undefined——
 * 调用方应回退到固定延迟而非猜测。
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

export interface AutoResumeDelayParams {
  /** 本次暂停的提供商原文重置提示，若有。 */
  resetHint?: string;
  /** 锚定绝对重置提示的时钟读数（默认 Date.now()）。 */
  nowMs?: number;
  /** 在 min/max 钳制**之前**施加的抖动比例（默认 0 = 不抖动）。 */
  jitterRatio?: number;
  /** 抖动的随机源（默认 Math.random）。 */
  random?: () => number;
  /** 正在启动的本次暂停的 1 起始尝试号。 */
  attempts: number;
  /** 自暂停开始以来已流逝的毫秒数（活动暂停为 0）。 */
  elapsedMs: number;
  minDelayMs: number;
  fallbackDelayMs: number;
  maxDelayMs: number;
}

/**
 * 先算出原始的封顶、抖动后启动延迟，再减去自该次暂停以来流逝的时间。
 * 在退避之前减流逝会让流逝量也被乘倍；在封顶之前减会让每次重启都
 * 重新等待一个已封顶的延迟。
 * 指数的防御性上限保证：病态尝试次数不会在触及 maxDelayMs 封顶之前使乘法溢出。
 */
export function computeAutoResumeDelayMs(params: AutoResumeDelayParams): number {
  const base = parseResetHintMs(params.resetHint, params.nowMs) ?? params.fallbackDelayMs;
  const exponent = Math.min(Math.max(params.attempts - 1, 0), 30);
  const backoff = base * 2 ** exponent;
  // 抖动在钳制**之前**，这样文档承诺的 minDelayMs 下限与 maxDelayMs
  // 上限对最终启动的延迟都仍然成立。
  const jr = params.jitterRatio ?? 0;
  const rand = params.random ?? Math.random;
  const jittered = jr > 0 ? backoff * (1 - jr + rand() * 2 * jr) : backoff;
  const clamped = Math.min(params.maxDelayMs, Math.max(params.minDelayMs, jittered));
  // 钳到上限的延迟对被同一配额事件暂停的每个运行都相同（羊群效应）：
  // 只要**抖动后**的值触及上限（恰好等于上限的退避
  // 也算——它的抖动上半支否则会堆成点质量），就只向下铺开，保持上限
  // 不变的同时让各启动时刻去相关。触顶抽第二个随机样本；未触顶的
  // 启动只用一个。
  const initialDelay =
    jr > 0 && jittered >= params.maxDelayMs
      ? Math.max(params.minDelayMs, Math.round(params.maxDelayMs * (1 - jr * rand())))
      : Math.round(clamped);
  return Math.max(params.minDelayMs, Math.round(initialDelay - Math.max(0, params.elapsedMs)));
}

/**
 * 监听 WorkflowManager 的用量限制暂停，在提供商配额很可能已恢复后
 * 自动恢复符合条件的运行。
 *
 * 事件驱动“fire and watch”：一次尝试在运行进入 usage_limit 暂停时消耗
 * （经 "paused" 事件实时，或冷启动时对已暂停运行一次性消耗），绝不在
 * 仅触发恢复时消耗。计时器触发时调用 resume()，若返回 false（租约繁忙、
 * 运行已不存在等），不消耗尝试，改为启动一个不退避的短重试，除非运行
 * 在磁盘上已达终端状态。若 resume() 返回 true，本调度器退后——运行
 * 再次撞墙时现有 "paused" 订阅以退避重启，"complete"/"error"/"stopped"
 * 则清理其计时器。
 */
export class UsageLimitScheduler {
  private readonly manager: SchedulableWorkflowManager;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly maxAttempts: number;
  private readonly minDelayMs: number;
  private readonly fallbackDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private readonly maxRefusals: number;
  private readonly diagnostic: (message: string, detail?: unknown) => void;

  private readonly state = new Map<string, RunState>();
  private disposed = false;
  /**
   * 本调度器正在自动恢复的运行（自身计时器已触发）。用以区分自动
   * 恢复的 "resumed" 事件与手动恢复：自动恢复必须保留退避计数器
   * （它本身就是退避），手动恢复则重置。
   */
  private readonly autoResumingRunIds = new Set<string>();

  private readonly onPaused = (event: { runId?: string; reason?: string; resetHint?: string }): void => {
    this.safe(() => this.handlePaused(event));
  };
  private readonly onTerminal = (event: { runId?: string }): void => {
    this.safe(() => this.cleanup(event?.runId));
  };
  private readonly onResumed = (event: { runId?: string }): void => {
    this.safe(() => this.handleResumed(event));
  };

  constructor(manager: SchedulableWorkflowManager, options: UsageLimitSchedulerOptions = {}) {
    this.manager = manager;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.fallbackDelayMs = options.fallbackDelayMs ?? DEFAULT_FALLBACK_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.jitterRatio = options.jitterRatio ?? 0.1;
    this.random = options.random ?? Math.random;
    this.maxRefusals = options.maxRefusals ?? DEFAULT_MAX_REFUSALS;
    this.diagnostic =
      options.onDiagnostic ??
      ((message, detail) => {
        console.warn(message, detail ?? "");
      });

    this.manager.on("paused", this.onPaused);
    this.manager.on("resumed", this.onResumed);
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
    this.manager.off("paused", this.onPaused);
    this.manager.off("resumed", this.onResumed);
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
    if (this.disposed || !event?.runId || event.reason !== "usage_limit") return;
    const runId = event.runId;

    // "paused" 事件在管理器为本次暂停的 persistRun() 写入之前触发
    // （见 executeRun() 的 catch 块：先 emit 再 persist），因此这里的磁盘
    // 读取对本次暂停正要设置的字段（status/pauseReason/resetHint）可能
    // 过期——但对 `autoResume` 不会：它在运行开始时固定，此后每次
    // persistRun() 都会持久化，过期读取仍正确。resetHint 直接取事件
    // 本身而非磁盘，避开该竞争。
    const persisted = this.safeLoad(runId);
    if (persisted?.autoResume === false) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: autoResume is disabled for this run, not arming`);
      return;
    }

    // 持久化计数也要校验（损坏/外来 JSON）：非法值会绕过放弃上限，
    // 并产出 NaN 的定时器延迟。
    const priorAttempts =
      this.state.get(runId)?.attempts ?? sanitizeAutoResumeAttempts(persisted?.autoResumeAttempts) ?? 0;
    // arm() 的两条路径都整体覆写 RunState，因此上一暂停周期留下的
    // 拒绝计数天然被重置。
    this.arm(runId, {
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
   * 某运行被恢复。若是我们恢复的（自动恢复计时器触发），保留退避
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
      if (run.status !== "paused" || run.pauseReason !== "usage_limit") continue;
      if (run.autoResume === false) continue;
      if (this.state.has(run.runId)) continue;

      // 同样的校验：损坏/外来值（NaN、字符串、负数）会绕过放弃上限，并产出 NaN 延迟。
      const priorAttempts = sanitizeAutoResumeAttempts(run.autoResumeAttempts) ?? 0;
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
        attempts: Math.max(priorAttempts, 1),
        resetHint: run.resetHint,
        elapsedMs,
      });
    }
  }

  // ---- arming / firing ------------------------------------------------------

  private arm(runId: string, params: { attempts: number; resetHint?: string; elapsedMs: number }): void {
    const existing = this.state.get(runId);
    if (existing?.timer !== undefined) this.clearTimer(existing.timer);

    if (params.attempts > this.maxAttempts) {
      const alreadyLogged = existing?.gaveUp === true;
      // 将计数器冻结在单一哨兵值（maxAttempts + 1）而非存储原始溢出值。
      // coldStartRearm() 读取持久化计数并在每次重启时加 1，不限制的话，
      // 已放弃运行的计数器会跨冷启动无界增长（…6, 7, 8… → "giving up
      // after 23"）。限制让持久化值幂等——重启已放弃的运行会
      // 重写同一个 6。
      const frozen = this.maxAttempts + 1;
      this.state.set(runId, { attempts: frozen, gaveUp: true });
      this.persistAttempts(runId, frozen);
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
    const delay = computeAutoResumeDelayMs({
      resetHint: params.resetHint,
      attempts: params.attempts,
      elapsedMs: params.elapsedMs,
      minDelayMs: this.minDelayMs,
      fallbackDelayMs: this.fallbackDelayMs,
      maxDelayMs: this.maxDelayMs,
      nowMs: anchorMs,
      jitterRatio: this.jitterRatio,
      random: this.random,
    });

    const timer = this.setTimer(() => this.safe(() => this.onTimerFire(runId)), delay);
    this.state.set(runId, { attempts: params.attempts, timer });
    this.persistAttempts(runId, params.attempts);
  }

  private async onTimerFire(runId: string): Promise<void> {
    if (this.disposed) return;
    const entry = this.state.get(runId);
    if (!entry || entry.gaveUp) return;
    // 计时器已触发，等待恢复期间清除其句柄。
    this.state.set(runId, { ...entry, timer: undefined });

    let resumed = false;
    // 标记为我们的恢复，让 resume() 内部同步触发、于其返回前发生的
    // handleResumed() 不把它误认为手动恢复，从而在序列中途重置退避。
    this.autoResumingRunIds.add(runId);
    try {
      resumed = await this.manager.resume(runId);
    } catch (err) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: resume() threw`, err);
      resumed = false;
    } finally {
      this.autoResumingRunIds.delete(runId);
    }
    if (this.disposed) return;

    if (resumed) {
      // 此处不再消耗/推进任何东西——若此运行再次撞墙，现有 "paused"
      // 订阅会（以退避）重启，而 "complete"/"error"/"stopped" 会在
      // 任何终端结果上清理。
      return;
    }

    // resume() 不抛错却返回 false：结构性拒绝（已在运行/已中止、无持久化
    // 脚本、或租约被他处持有），而非真正的失败尝试。按 bug (a) 的修复，
    // 这绝不能消耗一次尝试。区分“彻底消失”与“稍后重试”：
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
    const timer = this.setTimer(() => this.safe(() => this.onTimerFire(runId)), this.minDelayMs);
    this.state.set(runId, { ...current, refusals, timer });
  }

  // ---- helpers --------------------------------------------------------------

  private safeLoad(runId: string): PersistedRunState | undefined {
    try {
      // 调度只需要路由标量与恢复计数：预览视图不加载完整历史。
      const persistence = this.manager.getPersistence();
      return (persistence.loadPreview ? persistence.loadPreview(runId) : persistence.load(runId)) ?? undefined;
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
   * 走**管理器**（该字段的拥有者）：活运行设置 ManagedRun.autoResumeAttempts，
   * 于是之后每次 writeRunToDisk 都带着它；只有盘上记录时，在租约下合并。
   *
   * 同步是安全的：管理器写入在进程内是原子的，而且紧随此事件的暂停结算写入
   * 会读到那个活字段。过去这里推迟到微任务、并由调度器**直接** persistence.save
   * ——那是条旁路，下一次 writeRunToDisk 会把字段抹掉。
   *
   * 该方案在跨进程崩溃下本质仍有竞争（见类文档），它是尽力的持久性辅助，
   * 而非实时（内存）路径的正确性要求。
   */
  private persistAttempts(runId: string, attempts: number): void {
    if (this.disposed) return;
    try {
      this.manager.recordAutoResumeAttempts(runId, attempts);
    } catch (err) {
      this.diagnostic(`[usage-limit-scheduler] ${runId}: failed to persist autoResumeAttempts`, err);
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
