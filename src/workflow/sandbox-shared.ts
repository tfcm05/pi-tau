/**
 * 编排沙箱与工具沙箱共用的敏感键名单与 docker 客户端 env。
 * 概念硬分：process-sandbox（编排脚本）vs tool-sandbox（子代理工具）；本模块只去白名单/探测复制。
 */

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
  "DW_ORCHESTRATOR_SANDBOX", // child must not re-assert / recurse
]);

/** 与子进程白名单同规则：敏感键名不得经 hostGate.env 覆盖。 */
export function isSensitiveEnvKey(key: string): boolean {
  if (SENSITIVE_ENV_EXACT.has(key)) return true;
  if (SENSITIVE_ENV_PREFIXES.some((p) => key.startsWith(p))) return true;
  if (/secret|password|token|api[_-]?key|credential/i.test(key)) return true;
  return false;
}

/** 精确/前缀名单命中（不含正则兜底）——编排 env 透传过滤用。 */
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
