/**
 * 宿主会话捕获：从 AgentSession / ExtensionAPI 抓取会话稳定的 thenable send，
 * 供后台结果投递绑定使用（steal map / probe / pi.sendUserMessage 兜底）。
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  activeStreamingWaiters,
  boundSessionSends,
  getStreamingAckTimeoutMs,
  probedSessionIds,
  type ActiveStreamingWaiter,
} from "./registries.js";

export type DeliveryMessage = {
  customType: string;
  content: string;
  display: boolean;
  details?: { deliveryId?: string };
};

export type DeliverySend = (message: DeliveryMessage, options: { triggerTurn: boolean; deliverAs: "followUp" }) => unknown;

/**
 * 会话绑定探测的自定义类型（见 probeHostSessionSend）。只经 pi.sendMessage
 * 发送，好让 sendCustomMessage 捕获补丁识别当前宿主会话。仅用于捕获：打过补丁的
 * sendCustomMessage 会吞掉探测消息——不追加、不持久化、不触发回合。
 */
export const DELIVERY_PROBE_CUSTOM_TYPE = "workflow-delivery-probe";


/**
 * 安静的宿主（omp 自己从不发自定义消息）不会触发 AgentSession.prototype 补丁，
 * 因而永远捕获不到 thenable send。经 pi.sendMessage 做一次只用于捕获的探测即可
 * 强制触发：宿主的 void 包装会同步调用当前会话的 sendCustomMessage，原型补丁借此
 * 捕获接收者（绝不转发该探测），返回时 boundSessionSends 已填充完毕。
 *
 * 重试正确性：只有探测确实捕获到 send 才标记为已探测。若宿主 pi.sendMessage 抛错
 * （如启动早期的 "Extension runtime not initialized"），则不标记，下次
 * bindSessionDelivery 会再探，而不是永久静默。
 */
export function probeHostSessionSend(pi: ExtensionAPI, sessionId: string): void {
  if (probedSessionIds.has(sessionId)) return;
  try {
    pi.sendMessage({ customType: DELIVERY_PROBE_CUSTOM_TYPE, content: "", display: false }, { triggerTurn: false });
  } catch {
    // 探测是尽力而为；未捕获到 send 时绑定保持失败即保守。
    // 不标记为已探测——下一次 bindSessionDelivery 会重试。
    return;
  }
  if (boundSessionSends.has(sessionId)) probedSessionIds.add(sessionId);
}

let hostAgentSession = AgentSession;
const patchedSessionPrototypes = new WeakSet<object>();

/** 把投递捕获绑到宿主加载器的 class，而不是旁路的同名 SDK 副本。 */
export function installHostSessionCapture(sessionClass: typeof AgentSession): void {
  hostAgentSession = sessionClass;
  patchAgentSessionCapture();
}

/**
 * 从宿主的 **ExtensionAPI** 捕获触发式 send——bundle 发行方式下的正式通道。
 *
 * 与 captureHostSessionSend 互补：后者依赖「宿主加载器里的 AgentSession 类就是本包
 * import 的 SDK 副本」，但 pi 有自己的依赖树（pi 从自身 node_modules 加载
 * pi-coding-agent，与扩展的副本不同）时该前提不成立，prototype patch 永不命中；
 * 而 pi.sendMessage 路由的是 extensions/loader 里会转发到共享 runtime 的包装
 * sendMessage，所以 probeHostSessionSend 也捕获不到。
 *
 * 本通道不依赖类身份：`pi.sendUserMessage` 闭包绑定发起会话的 AgentSession，
 * 且必定触发新回合（宿主实现内部直接 `this.prompt(...)`，无需 triggerTurn 选项）。
 * 返回值是 void——拿不到真 thenable 做异步 ACK，故这里返回一个立即 resolve 的
 * thenable，把「同步调用成功」视为「已投递」：若调用同步抛错（会话过期 /
 * assertActive 失败），tryDeliverEndpoint 的 catch 分支会保留磁盘 pending
 * （不破坏失败即保守的语义）；正常路径下回合已启动、内容已入会话，
 * 磁盘标记随即清除以防重复。
 */
export function piTriggerSend(pi: ExtensionAPI): DeliverySend | undefined {
  if (typeof pi.sendUserMessage !== "function") return undefined;
  return (message, options) => {
    // deliverAs 在流式 TUI 下排队，空闲时由宿主注入；非流式直接 prompt。
    void pi.sendUserMessage(message.content, { deliverAs: options.deliverAs });
    return Promise.resolve(true);
  };
}

export interface StealCandidate {
  sendCustomMessage?: DeliverySend;
  isStreaming?: boolean;
  isIdle?: boolean;
  waitForIdle?: () => Promise<void>;
  agent?: {
    hasQueuedMessages?: () => boolean;
  };
  subscribe?: (
    listener: (event: {
      type?: string;
      message?: { role?: string; customType?: string; details?: unknown };
      followUp?: readonly unknown[];
      steering?: readonly unknown[];
    }) => void,
  ) => () => void;
  sessionManager?: {
    persist?: boolean;
    getSessionId?: () => string;
    getSessionName?: () => string | undefined;
    getEntries?: () => Array<{ type?: string; customType?: string; details?: unknown }>;
    getBranch?: () => Array<{ id?: string; type?: string; customType?: string; details?: unknown }>;
    getSessionFile?: () => string | undefined;
    isPersisted?: () => boolean;
    isSessionOnDisk?: () => boolean;
  };
  _resourceLoader?: { noExtensions?: boolean };
  _bindExtensionCore?: (...args: unknown[]) => unknown;
}

function hostSessionIdToSteal(session: StealCandidate, probe?: boolean): string | undefined {
  const sm = session.sessionManager;
  if (!sm) return undefined;
  if (session._resourceLoader?.noExtensions === true) return undefined;
  try {
    const name = sm.getSessionName?.();
    if (typeof name === "string" && name.startsWith("workflow:")) return undefined;
  } catch {
    // getSessionName 不可用——继续评估
  }
  if (typeof session.sendCustomMessage !== "function") return undefined;
  const sid = sm.getSessionId?.();
  // 探测例外：探测仅绕过这一道持久化门；上方 sessionManager 是否存在、
  // noExtensions、以及 workflow: 前缀名门依然生效。理由：无名的内存中工作流
  // 子会话已在 bindCore 钩子处被 noExtensions/isPersisted 排除（probe=false），
  // 而探测只经当前运行此扩展的会话的 pi.sendMessage 发出
  // ——它不可能触及外部会话或子会话。omp 的 print 模式宿主在 session_start
  // 时上报 isSessionOnDisk()===false（绑定后才惰性持久化），
  // 因此该门不得拒绝携带探测的 send。
  if (!probe) {
    try {
      if (typeof sm.isPersisted === "function") {
        if (!sm.isPersisted()) return undefined;
      } else if (typeof sm.isSessionOnDisk === "function") {
        if (!sm.isSessionOnDisk()) return undefined;
      } else if (sm.persist !== true) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }
  return sid;
}

function deliveryIdFromDetails(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const deliveryId = (details as { deliveryId?: unknown }).deliveryId;
  return typeof deliveryId === "string" && deliveryId ? deliveryId : undefined;
}

/** 扫描 SDK 的 JSONL 记录，不整段分配会话历史。 */
export function sessionFileContainsEntry(path: string, entry: object): boolean {
  const needle = Buffer.from(`\n${JSON.stringify(entry)}\n`);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    // 增量扫描：会话文件只追加，而投递 ACK 路径每次检查都
    // 重扫它——从上次扫到的偏移继续（留 needle 长度的重叠），而非从 0 开始。
    // 尾部未命中时回退一次头部扫描：两次投递交错时条目可能落在缓存偏移之前。
    // - 用 needle.length（而非 needle.length-1）：缓存偏移是最后扫描字节的
    // 下一位，跨偏移的 needle 可能起始于 offset-1，因此尾窗必须从
    // resumeFrom 起覆盖 needle.length 字节。窄一字节的话，对已存在条目的
    // 重复检查必定尾扫不中、退化成全量头扫（r1 M1）。条目之后又有新写入
    // 时仍会回退一次头扫——可接受。
    const resumeFrom = Math.max(0, (sessionScanOffsets.get(path) ?? 0) - needle.length);
    const foundInTail = scanRegion(fd, needle, resumeFrom);
    const end = lseekEnd(fd);
    rememberScanOffset(path, end);
    if (foundInTail) return true;
    if (resumeFrom > 0) return scanRegion(fd, needle, 0, resumeFrom + needle.length - 1);
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * 每个会话文件最后完整扫到的字节偏移（文件只追加）。有界：每个触碰过的
 * 会话文件一条；超过 128 条时 LRU 逐出（每次命中都 delete+set，让 ACK
 * 热路径的条目常驻）。
 */
const sessionScanOffsets = new Map<string, number>();
const SESSION_SCAN_OFFSETS_CAP = 128;

function rememberScanOffset(path: string, end: number): void {
  sessionScanOffsets.delete(path);
  sessionScanOffsets.set(path, end);
  if (sessionScanOffsets.size > SESSION_SCAN_OFFSETS_CAP) {
    const oldest = sessionScanOffsets.keys().next().value;
    if (oldest !== undefined) sessionScanOffsets.delete(oldest);
  }
}

function lseekEnd(fd: number): number {
  try {
    return fstatSync(fd).size;
  } catch {
    return 0;
  }
}

function scanRegion(fd: number, needle: Buffer, start: number, end?: number): boolean {
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let position = start;
  let tail: Buffer = Buffer.alloc(0);
  for (;;) {
    const budget = end === undefined ? chunk.length : Math.min(chunk.length, end - position);
    if (budget <= 0) return false;
    const count = readSync(fd, chunk, 0, budget, position);
    if (count === 0) return false;
    position += count;
    const window = Buffer.concat([tail, chunk.subarray(0, count)]);
    if (window.indexOf(needle) !== -1) return true;
    tail = window.subarray(Math.max(0, window.length - needle.length + 1));
  }
}

function sessionHasDelivery(session: StealCandidate, deliveryId: string): boolean | undefined {
  const sm = session.sessionManager;
  if (typeof sm?.getBranch !== "function" || typeof sm.getSessionFile !== "function") return undefined;
  try {
    const entries = sm
      .getBranch()
      .filter(
        (entry) =>
          typeof entry.id === "string" &&
          entry.type === "custom_message" &&
          entry.customType === "workflow-result" &&
          deliveryIdFromDetails(entry.details) === deliveryId,
      );
    const file = sm.getSessionFile();
    // getEntries 包含被放弃的分支；即便 getBranch 也可能在持久化失败/惰性
    // 持久化后含一条仅内存的条目。两者单独都不构成 ACK。
    return !!file && entries.some((entry) => sessionFileContainsEntry(file, entry));
  } catch {
    return undefined;
  }
}

export function captureHostSessionSend(session: StealCandidate, probe?: boolean): void {
  const sid = hostSessionIdToSteal(session, probe);
  const send = session.sendCustomMessage;
  if (!sid || typeof send !== "function") return;

  boundSessionSends.set(sid, (message, options) => {
    const deliveryId = deliveryIdFromDetails(message.details);
    if (deliveryId && sessionHasDelivery(session, deliveryId) === true) return Promise.resolve();

    if (!deliveryId) {
      return send.call(session, message, options);
    }
    if (typeof session.subscribe !== "function" || sessionHasDelivery(session, deliveryId) === undefined) {
      return Promise.reject(new Error("宿主无法确认工作流结果投递"));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let started = false;
      let waitingForIdle = false;
      let unsubscribe = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        activeStreamingWaiters.delete(waiterRecord);
        unsubscribe();
        if (error) reject(error);
        else resolve();
      };

      const waiterRecord: ActiveStreamingWaiter = {
        sessionId: sid,
        deliveryId,
        hasStarted: () => started,
        cancel: (err) => finish(err),
      };
      activeStreamingWaiters.add(waiterRecord);

      const ackTimeoutMs = getStreamingAckTimeoutMs();
      if (ackTimeoutMs > 0) {
        timer = setTimeout(() => {
          queueMicrotask(() => {
            if (settled) return;
            if (sessionHasDelivery(session, deliveryId) === true) finish();
            // 启动之前不存在宿主队列项，故重试是安全的。一旦
            // 已启动，绝不要凭经过的时间推断未投递。
            else if (!started) finish(new Error("等待空闲宿主超时"));
          });
        }, ackTimeoutMs);
        timer.unref?.();
      }

      unsubscribe =
        session.subscribe?.((event) => {
          if (event.type === "message_end") {
            // 新会话仅在其首条助手消息完成时才可能冲刷该输入。
            // 要复查磁盘，而不只是自定义输入事件。
            queueMicrotask(() => {
              if (settled) return;
              const persisted = sessionHasDelivery(session, deliveryId);
              if (persisted === true) finish();
              // 持久化失败不能证明已启动的提示被取消。
              // 其 send Promise 仍是失败边界。
            });
            return;
          }

          if (event.type === "agent_settled" || event.type === "compaction_end") {
            // 无关的 queue_update 只描述用户文本；它无法
            // 确立对自定义 follow-up 的归属或消费关系。
            queueMicrotask(startWhenIdle);
          }
        }) ?? (() => {});

      function startWhenIdle() {
        if (!deliveryId || !send) return;
        if (settled || started) return;
        if (session.isStreaming || session.isIdle === false) {
          if (!waitingForIdle && typeof session.waitForIdle === "function") {
            waitingForIdle = true;
            void session.waitForIdle().then(() => {
              waitingForIdle = false;
              startWhenIdle();
            }, finish);
          }
          return;
        }
        if (session.sessionManager?.getSessionId?.() !== sid) {
          finish(new Error("投递前宿主会话身份已变更"));
          return;
        }
        if (sessionHasDelivery(session, deliveryId) === true) {
          finish();
          return;
        }
        // 空闲检查与发送之间没有 await：此路径绝不会在宿主
        // 不可观测的 follow-up 队列中装入自定义消息。
        started = true;
        if (timer) clearTimeout(timer);
        try {
          const pending = send.call(session, message, options);
          if (pending == null || typeof (pending as { then?: unknown }).then !== "function") {
            finish(new Error("工作流结果发送未返回 thenable"));
            return;
          }
          Promise.resolve(pending).then(
            () =>
              finish(
                sessionHasDelivery(session, deliveryId) === true
                  ? undefined
                  : new Error("宿主 send 已落定但未持久化工作流结果"),
              ),
            (error) => finish(sessionHasDelivery(session, deliveryId) === true ? undefined : error),
          );
        } catch (error) {
          finish(error);
        }
      }
      startWhenIdle();
    });
  });
}

/**
 * 从 *宿主* AgentSession 捕获返回 Promise 的 send。bindCore 的
 * `actions.sendMessage` 是 fire-and-forget（void + 吞 reject），绝不能当 ACK
 * 通道。子会话永不进入此 map。
 */
export function patchAgentSessionCapture(): void {
  try {
    const proto = hostAgentSession.prototype as unknown as StealCandidate;
    if (patchedSessionPrototypes.has(proto)) return;
    const original = proto.sendCustomMessage;
    if (typeof original !== "function") {
      // AgentSession 形状已变更——无 steal 时绑定保持失败即保守。
      return;
    }
    patchedSessionPrototypes.add(proto);
    // 主捕获钩子：`_bindExtensionCore` 在会话构造时运行，早于任何扩展代码，
    // 因此原版 pi 宿主无需探测就会被捕获。omp 分支的 bundle 不暴露该符号
    // ——用 typeof 守卫，使补丁在那里成为空操作，改由探测回退负责捕获。
    // 所有原有门仍然生效（含持久化门，probe=false）。
    if (typeof proto._bindExtensionCore === "function") {
      const bindCore = proto._bindExtensionCore;
      proto._bindExtensionCore = function patchedBindExtensionCore(this: StealCandidate, ...args: unknown[]) {
        try {
          captureHostSessionSend(this, false);
        } catch {
          // 绝不要破坏会话构造
        }
        return bindCore.apply(this, args);
      };
    }
    // 以运行时的实时会话作为 receiver 调用原始函数。`.bind(proto)` 转发
    // 会把 receiver 冻结为原型，而绑定函数的 receiver 无法被
    // `.call(this, …)` 覆盖——原始函数将以 `this.agent` 为 undefined 运行，
    // 每个非触发的 send 都会被拒绝，静默丢失投递。补丁先于会话
    // 构造：此处的 this 就是稍后调用 sendCustomMessage 的会话。
    proto.sendCustomMessage = function patchedSendCustomMessage(
      this: StealCandidate,
      message: { customType: string; content: string; display: boolean },
      options: { triggerTurn: boolean; deliverAs: "followUp" },
    ) {
      const isProbe = message?.customType === DELIVERY_PROBE_CUSTOM_TYPE;
      try {
        captureHostSessionSend(this, isProbe);
      } catch {
        // 绝不要破坏宿主 send
      }
      // 只用于捕获的探测：它存在的唯一目的就是触发此捕获补丁。
      // 绝不追加到 agent.state.messages，绝不写入会话条目，
      // 绝不注入 LLM 用户回合——完全吞掉它。
      if (isProbe) return Promise.resolve();
      return original.call(this, message, options);
    };
  } catch {
    // AgentSession 不可用或形状已变更——无 steal 时绑定保持失败即保守
  }
}
