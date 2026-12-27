/**
 * 编排沙箱与工具沙箱共用的敏感键名单与 docker 客户端 env。
 * 概念硬分：process-sandbox（编排脚本）vs tool-sandbox（子代理工具）；本模块只去白名单/探测复制。
 */

import { tmpdir } from "node:os";

const SENSITIVE_ENV_PREFIXES = [
  "AWS_",
  "OPENAI_",
  "ANTHROPIC_",
  "GITHUB_",
  "GH_",
  "NPM_",
  "DOCKER_",
  "DW_PROBE_",
  "PI_",
  "SSH_",
] as const;

const SENSITIVE_ENV_EXACT = new Set([
  "API_KEY",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "CREDENTIALS",
  "NODE_AUTH_TOKEN",
  "DW_ORCHESTRATOR_SANDBOX", // 子进程不得再次断言或递归启动
]);

/** 与子进程白名单同规则：敏感键名不得经 hostGate.env 覆盖。 */
export function isSensitiveEnvKey(key: string): boolean {
  if (SENSITIVE_ENV_EXACT.has(key)) return true;
  if (SENSITIVE_ENV_PREFIXES.some((p) => key.startsWith(p))) return true;
  if (/secret|password|token|api[_-]?key|credential/i.test(key)) return true;
  return false;
}

/** 精确/前缀名单命中（不含正则保底）——编排 env 透传过滤用。 */
export function isExactOrPrefixSensitiveEnvKey(key: string): boolean {
  if (SENSITIVE_ENV_EXACT.has(key)) return true;
  return SENSITIVE_ENV_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * docker **客户端**进程的 env：PATH + 让 rootless/context/远端 daemon 能连上的变量。
 * 只给 docker CLI 本身，不进容器（容器 env 只来自显式 `-e`）。
 * 注意：DOCKER_HOST 指向远端 daemon 时，`-v` 的路径按远端主机解析。
 */
export function dockerClientEnv(parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: parent.PATH ?? "/usr/bin:/bin" };
  for (const key of [
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "DOCKER_CONTEXT",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
    "XDG_RUNTIME_DIR",
    "HOME",
  ]) {
    if (parent[key] !== undefined) out[key] = parent[key];
  }
  return out;
}

/**
 * 子进程/容器可见环境：保留 PATH/locale/TMP，剥敏感前缀与探针密钥。
 * 不继承 `DW_ORCHESTRATOR_SANDBOX`，避免子进程再次 fork。
 */
export function buildOrchestratorChildEnv(
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: parent.PATH ?? "/usr/bin:/bin",
    HOME: parent.HOME ?? tmpdir(),
    TMPDIR: parent.TMPDIR ?? tmpdir(),
    LANG: parent.LANG,
    LC_ALL: parent.LC_ALL,
    TERM: parent.TERM,
  };
  // 子进程只拿上面那组固定变量，外加两个 NODE_*：其余一律不拷贝。
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (isExactOrPrefixSensitiveEnvKey(key)) continue;
    if (/secret|password|token|api[_-]?key|credential/i.test(key)) continue;
    // 不要拷贝任意宿主 env——只放行上面的白名单外加明确安全的 NODE_*。
    if (key === "NODE_PATH" || key === "NODE_EXTRA_CA_CERTS") {
      out[key] = value;
    }
  }
  // stdio 模式标记由容器启动方设置，不在这里。
  return out;
}
