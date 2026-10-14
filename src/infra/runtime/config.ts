/**
 * pi-dynamic-workflows 的配置常量。
 */

/** 每次工作流运行允许的最大 agent 数量。 */
export const MAX_AGENTS_PER_RUN = 1000;

/** 单个 agent 的默认超时时间（毫秒）。null 表示无硬超时。 */
export const DEFAULT_AGENT_TIMEOUT_MS = 1_800_000; // 30 分钟

/** 顶层排空（drain）的总时限（毫秒）。排空超时后中止所有在途调用以控制损失。 */
export const RUN_DRAIN_TIMEOUT_MS = 300_000; // 5 分钟

/**
 * 运行已被中止后，终止排水额外拥有的宽限（毫秒）。
 *
 * 与 `RUN_DRAIN_TIMEOUT_MS` 的分工：后者是**不论是否中止**都要遵守的总上限，
 * 按「正常排空最慢的 agent 要多久」定；前者只在**中止已触发**时生效，
 * 按「协作式中止的正常 teardown 要多久」定，因此短得多。两者取小。
 *
 * 为什么中止后要更短：中止是一条协作式信号，收到信号的 runner 在毫秒级
 * 内就结束了；还拖着的必然是**忽略信号的** runner 或**不死的 subagent
 * 进程**，继续等它只是让运行无法进入终态。
 */
export const DEFAULT_DRAIN_ABORT_GRACE_MS = 10_000; // 10 秒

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

/** 默认用户级模型档位文件（相对 home）。实际路径见 getModelTierConfigPath()。 */
export const MODEL_TIERS_FILE = ".pi/workflows/model-tiers.json";

/**
 * 命名工作流子 agent 定义目录。按项目相对路径解析（cwd/.pi/agents），
 * 同时查用户级 `~/.pi/agent/agents/`（经 agents/registry.ts 的
 * `getAgentDir()`）。名称冲突时项目条目优先，其次用户位置。
 * 每个 `*.md` 文件即一个 agent 定义（frontmatter + body prompt）。
 */
export const AGENTS_DIR = ".pi/agents";
