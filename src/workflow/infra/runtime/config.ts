/**
 * pi-tau 的配置常量。
 */

/** 每次工作流运行允许的最大 agent 数量。 */
export const MAX_AGENTS_PER_RUN = 1000;

/** 单个 agent 的默认超时时间（毫秒）。null 表示无硬超时。 */
export const DEFAULT_AGENT_TIMEOUT_MS = 1_800_000; // 30 分钟

/** 顶层收尾（settle）总时限（毫秒）。收尾超时即中止所有在途调用以控制损失。 */
export const RUN_SETTLE_TIMEOUT_MS = 300_000; // 5 分钟

/**
 * 运行已被中止后，终止排水额外拥有的宽限（毫秒）。
 *
 * 与 `RUN_SETTLE_TIMEOUT_MS` 的分工：后者是**不论是否中止**都要遵守的总上限，
 * 按「正常收尾最慢的 agent 要多久」来定；前者只在「中止已触发」时生效，后者按协作式中止
 * 下正常 teardown 需要多久来定，因此短得多。两者取较小值。
 *
 * 中止后的宽限更短的原因：中止是协作式信号，收到信号的 runner 在毫秒级内就会结束；仍在
 * 拖延的，要么是忽略了信号的 runner，要么是不会退出的 subagent 进程，继续等只会让运行无法
 * 进入终态。
 */
export const DEFAULT_SETTLE_ABORT_GRACE_MS = 10_000; // 10 秒

/** 最大并发 agent 数量。 */
export const MAX_CONCURRENCY = 16;

/** 可恢复 agent 失败后的最大自动重试次数。 */
export const MAX_AGENT_RETRIES = 3;

/**
 * `agent()` 的 `timeoutMs` 与运行级 `agentTimeoutMs` 的上界。
 *
 * 2^31-1 不是随便挑的：Node 的 `setTimeout` 把它当 32 位有符号毫秒数，
 * 超出的值会溢出并变成 1ms 的定时器——一个写上天的超时反而让 agent 瞬间被杀。
 * 所以上界由宿主定时器本身给出，而非凭感觉定一个“足够大”的数。
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * 重试退避的上限（毫秒）。
 *
 * 为什么封顶：退避期间重试仍占用并发槽，且这段等待只在结束后才检查 abort。
 * 在“别猛击提供商”与“暂停/停止能及时生效”之间，2000ms 是分界点。
 */
export const MAX_RETRY_BACKOFF_MS = 2_000;

/** 重试退避基数（毫秒）：默认 `min(250 * 2^(N-1), 2000)`。 */
export const RETRY_BACKOFF_BASE_MS = 250;

/**
 * 命名工作流子 agent 定义目录。按项目相对路径解析（cwd/.pi/agents），
 * 同时查用户级 `~/.pi/agent/agents/`（经 agents/registry.ts 的
 * `getAgentDir()`）。名称冲突时项目条目优先，其次用户位置。
 * 每个 `*.md` 文件即一个 agent 定义（frontmatter + body prompt）。
 */
export const AGENTS_DIR = ".pi/agents";

/**
 * 收敛成 `[min, max]` 内的整数；非数值、非有限值或小于 `min` 时返回 `undefined`，
 * 由调用方给出默认值。设置项、脚本参数与面板输入共用。
 */
export function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return undefined;
  return Math.min(max, Math.floor(value));
}
