/**
 * 子代理 TaskPolicy 判定（独立模块，不与 plan/host-policy 共用判定函数）。
 * 仅复用 net 辅助：looksLikePublicHttpUrl / isPrivateIp。
 */

import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { isPrivateIp, looksLikePublicHttpUrl } from "../infra/net/public-url.js";
import type { TaskPolicy, ToolCallInspection } from "./types.js";

export type PolicyDecision =
  | { allow: true }
  | { allow: false; reason: string };

/**
 * P1.1 / P1.2：shell 二进制。
 * - 短名 / 绝对 / 相对（./bash、../bin/sh）
 * - 可前缀 env、busybox、command|builtin|exec（含 command -p）
 * - 名：bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh
 */
const SHELL_PREFIX = String.raw`(?:(?:command|builtin|exec)(?:\s+-p)?\s+|busybox\s+|env\s+)*`;
const SHELL_PATH = String.raw`(?:(?:\./|\.\./)+(?:[\w.-]+/)*|/(?:[\w.-]+/)*)?`;
const SHELL_NAME = String.raw`(?:bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh)`;
const SHELL_BIN = String.raw`${SHELL_PREFIX}${SHELL_PATH}${SHELL_NAME}`;
/**
 * -c 前可插：
 * - 取值 flag：-o/-O/+o/+O WORD、--rcfile/--init-file[=]WORD（P1.2；+O 关 shopt）
 * - --long（无值或 =val）
 * - 不含字母 c 的短选项簇（-l）；-c 可独立或嵌在簇（-lc / -cl）
 */
const SHELL_FLAGS_BEFORE_C = String.raw`(?:\s+(?:[+-][oO]\s+\S+|--(?:rcfile|init-file)(?:=\S+|\s+\S+)|--[\w-]+(?:=\S+)?|-(?![a-zA-Z]*c)[a-zA-Z]+))*`;
const SHELL_C_CARRIER = String.raw`\s+(?:-c\b|-[a-zA-Z]*c[a-zA-Z]*)\b`;
/** 检测 shell … -c（含包装）；用于 WORKTREE_BASH_BAD 与间接引用 fail-closed。 */
const SHELL_DASH_C_DETECT = new RegExp(
  String.raw`(?:^|[\s;|&])${SHELL_BIN}${SHELL_FLAGS_BEFORE_C}${SHELL_C_CARRIER}`,
  "i",
);
/** 抽出 -c 参数串（单/双/无引号）。 */
const SHELL_DASH_C_EXTRACT = new RegExp(
  String.raw`(?:^|[\s;|&])${SHELL_BIN}${SHELL_FLAGS_BEFORE_C}${SHELL_C_CARRIER}\s+(?:'([^']*)'|"([^"]*)"|(\S+))`,
  "gi",
);

/** 极窄只读探测：与「可写 / 网络发数」明确分开。 */
const READONLY_PROBE_OK = [
  /^\s*(ls|pwd|printf|echo|true|false|test|\[)\b/,
  /^\s*(cat|head|tail|wc|file|stat|rg|grep|find|fd)\b/,
  /^\s*git\s+(status|log|diff|show|branch|rev-parse)\b/i,
];

const READONLY_PROBE_BAD = [
  /\brm\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bchmod\b/i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\bnc\b/i,
  // 命令词 ssh，避免 word-boundary ssh 误伤路径段 `.ssh`
  /(?:^|[\s;|&`$()])ssh(?=[\s;|&]|$)/i,
  /[>]{1,2}/,
  /\|\s*(?:(?:(?:\.\/|\.\.\/)+(?:[\w.-]+\/)*|\/(?:[\w.-]+\/)*)?(?:bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh))\b/i,
];

/** worktree-only 也禁的逃逸 / 网络面（仍允许 worktree 内重定向，见下方 fs 检查）。 */
const WORKTREE_BASH_BAD = [
  /\|\s*(?:(?:(?:\.\/|\.\.\/)+(?:[\w.-]+\/)*|\/(?:[\w.-]+\/)*)?(?:bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh))\b/i,
  // 命令词边界：不得用 \bssh\b（会匹配路径 `.ssh`）
  /(?:^|[\s;|&`$()])(?:curl|wget|nc|ncat|ssh|scp|ftp)(?=[\s;|&]|$)/i,
  /\bpython(?:3)?\s+-c\b/i,
  /\bnode\s+-e\b/i,
  /\bperl\s+-e\b/i,
  /\bruby\s+-e\b/i,
  // P1 H3 / P1.1：shell -c（-lc、--noprofile、绝对路径、dash）——字面量闸看不到 -c 串内目标
  SHELL_DASH_C_DETECT,
];

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function pathFromInput(input: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** path 是否落在允许根之下（解析后）。 */
export function pathUnderRoots(filePath: string, roots: string[], cwd: string): boolean {
  if (!filePath) return false;
  const abs = isAbsolute(filePath) ? normalize(filePath) : resolve(cwd, filePath);
  for (const root of roots) {
    const rootAbs = isAbsolute(root) ? normalize(root) : resolve(cwd, root);
    if (abs === rootAbs) return true;
    const rel = relative(rootAbs, abs);
    if (rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) return true;
  }
  return false;
}

/** 敏感路径：即使在 readRoot 内也拒（防密钥/元数据读穿）。 */
export function isSensitivePath(filePath: string, cwd: string): boolean {
  if (!filePath) return false;
  // git blob 风格：HEAD:.env / origin/main:path/.env —— 评估冒号右侧
  const colon = filePath.lastIndexOf(":");
  if (colon >= 0) {
    const left = filePath.slice(0, colon);
    const right = filePath.slice(colon + 1);
    // left 像 git ref（不含绝对路径前缀）；右侧再走敏感判定
    if (
      right &&
      left.length > 0 &&
      !left.startsWith("/") &&
      !left.startsWith("~") &&
      /^[A-Za-z0-9._\/-]+$/.test(left)
    ) {
      if (isSensitivePath(right, cwd)) return true;
    }
  }
  const expanded = filePath.startsWith("~/") ? `${homedir()}/${filePath.slice(2)}` : filePath;
  const abs = isAbsolute(expanded) ? normalize(expanded) : resolve(cwd, expanded);
  const home = homedir();
  const lower = abs.toLowerCase();
  const base = abs.split(sep).pop()?.toLowerCase() ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  // 凭据类文件名（任意目录下）：npm/netrc/git-credentials 与 ssh 私钥（id_rsa*、id_ed25519* 等）。
  if (base === ".npmrc" || base === ".netrc" || base === ".git-credentials" || base === ".pgpass") return true;
  // ssh 私钥名：`id_rsa` / `id_dsa` / `id_ecdsa` / `id_ed25519` 开头的文件名一律拒（含 id_ed25519_github、id_rsa2、
  // id_ecdsa_sk、id_rsa.old 等任意后缀），只放行以 `.pub` 结尾的公钥。不按扩展名放行源码文件：
  // `id_rsa_test.go` 这类名字会被误拒，取 fail-closed。
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(base) && !base.endsWith(".pub")) return true;
  if (abs.includes(`${sep}.aws${sep}credentials`)) return true;
  // git 配置与 hooks：写入即宿主侧执行（fsmonitor/sshCommand/hook），读也不放。
  if (/\/\.git\/config(?:\.[^/]*)?$/.test(abs.split(sep).join("/"))) return true;
  if (abs.includes(`${sep}.git${sep}hooks${sep}`) || abs.endsWith(`${sep}.git${sep}hooks`)) return true;
  if (abs.includes(`${sep}.ssh${sep}`) || abs.endsWith(`${sep}.ssh`)) return true;
  if (lower.includes(`${sep}.gnupg${sep}`) || lower.endsWith(`${sep}.gnupg`)) return true;
  if (home && (abs === `${home}/.ssh` || abs.startsWith(`${home}/.ssh/`))) return true;
  if (abs.includes(`${sep}policies${sep}`) && abs.endsWith(".json")) {
    // 密封 TaskPolicy 路径：禁止子代理读写自己的策略卡
    if (abs.includes(`${sep}runs${sep}`) && abs.includes(`${sep}policies${sep}`)) return true;
  }
  return false;
}

/** 展开 $HOME / ~/ 以便敏感路径判定。 */
function expandEnvPath(p: string): string {
  if (p.startsWith("~/")) return `${homedir()}/${p.slice(2)}`;
  if (p === "$HOME" || p === "${HOME}") return homedir();
  if (p.startsWith("$HOME/")) return `${homedir()}/${p.slice(6)}`;
  if (p.startsWith("${HOME}/")) return `${homedir()}/${p.slice(8)}`;
  return p;
}

const BASH_BUILTIN_OR_TOOL =
  /^(?:cd|ls|pwd|echo|printf|true|false|test|cat|head|tail|tee|cp|mv|rm|dd|chmod|chown|curl|wget|git|rg|grep|find|fd|file|stat|wc|ssh|scp|ftp|nc|ncat|python|python3|node|perl|ruby|bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh|busybox|command|builtin|exec)$/i;

/** 路径候选：绝对、~/、含 /、相对 basename（.env）、带扩展名、或 $HOME。 */
function looksLikePathToken(token: string): boolean {
  if (!token || token.startsWith("-")) return false;
  if (/^(?:&&|\|\||\||&|;)$/.test(token)) return false;
  if (BASH_BUILTIN_OR_TOOL.test(token)) return false;
  if (token.startsWith("/") || token.startsWith("~/") || token.startsWith("./") || token.startsWith("../")) {
    return true;
  }
  if (token.includes("/")) return true;
  if (token.startsWith(".")) return true;
  if (/^\$(?:\{?HOME\}?)/.test(token)) return true;
  if (/\.[A-Za-z0-9]{1,16}$/.test(token)) return true;
  return false;
}

/** 剥引号与命令替换粘连的尾部 )/` —— 否则 `$(cat .env)` 抽成 `.env)` 漏检。 */
function stripBashTokenNoise(raw: string): string {
  let t = raw.replace(/^['"]+|['"]+$/g, "");
  // 反复剥尾部 )/`'" ，覆盖 nested / 粘连
  while (/[)"'`]$/.test(t)) t = t.slice(0, -1);
  while (t.startsWith("(")) t = t.slice(1);
  return t;
}

function pushPath(out: string[], raw: string): void {
  const cleaned = expandEnvPath(stripBashTokenNoise(raw));
  if (cleaned) out.push(cleaned);
}

/**
 * 从 bash 命令抽取路径候选（含相对 basename，如 `.env` / `.ssh/id_rsa`）。
 * 一律交由调用方 resolve 后走 isSensitivePath + roots。
 *
 * P1：剥 token 尾部 `)`（`export $(cat .env)`）；抽出 `HEAD:.env` / `:*:.env`
 * 类 git blob 路径的冒号右侧。仍是字面量/token 级闸——不解析 shell AST。
 */
export function extractBashPaths(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/(?:>>?)\s*([^\s|;|&><]+)/g)) {
    pushPath(out, m[1]!);
  }
  for (const m of command.matchAll(/\bof=([^\s|;|&><]+)/gi)) {
    pushPath(out, m[1]!);
  }
  for (const m of command.matchAll(/(?:^|[\s"'=`])(~?(?:\/[\w.@%+=:,-]+)+)/g)) {
    if (m[1]) pushPath(out, m[1]);
  }
  // git show HEAD:.env / branch:path/.env / :.env —— 冒号右侧当地盘路径候选
  for (const m of command.matchAll(/\b(?:HEAD|[A-Za-z0-9._\/-]+):([^\s|;|&><"']+)/g)) {
    pushPath(out, m[1]!);
  }
  for (const raw of command.split(/[\s|;|&><]+/)) {
    if (!raw) continue;
    const cleaned = stripBashTokenNoise(raw);
    if (looksLikePathToken(cleaned)) pushPath(out, cleaned);
    // 整 token 是 ref:path 时也抽右侧
    const colon = cleaned.indexOf(":");
    if (colon > 0 && looksLikePathToken(cleaned.slice(colon + 1))) {
      pushPath(out, cleaned.slice(colon + 1));
    }
  }
  return [...new Set(out)];
}

/**
 * 命令替换 `$(...)` / `` `...` `` 内若点名敏感路径 → 整命令拒（fail-closed）。
 * 例：`export $(cat .env)`、`x=$(head .ssh/id_rsa)`。
 */
export function commandSubstTouchesSensitive(command: string, cwd: string): boolean {
  for (const m of command.matchAll(/\$\(([^)]*)\)|`([^`]*)`/g)) {
    const inner = (m[1] ?? m[2] ?? "").trim();
    if (!inner) continue;
    for (const p of extractBashPaths(inner)) {
      if (isSensitivePath(p, cwd)) return true;
    }
    // 内层再含替换时仍靠字面量；嵌套上限见静态闸文档
  }
  return false;
}

/** 抽出 shell -c 参数串（单/双/无引号；含 -lc / 取值 flag / 绝对与相对路径 / ash|ksh）。 */
export function extractShellDashCArgs(command: string): string[] {
  const out: string[] = [];
  // 每轮重建：global RegExp 的 lastIndex 在 matchAll 外复用会漏匹配
  const re = new RegExp(SHELL_DASH_C_EXTRACT.source, "gi");
  for (const m of command.matchAll(re)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

/**
 * 未解析的 `$var` / `${var}` 路径间接（除 $HOME / ${HOME}）。
 * worktree-only / readonly-probe 下故意 fail-closed：字面量闸看不到间接目标。
 * 不挡 `echo $PATH` 这类明显非路径 builtin 的纯文本变量——仅当与路径向工具/
 * 重定向 / of= 同现时拒绝。
 * P1.1/P1.2：亦检查 shell -c 包装（-lc、取值 flag、相对路径、ash|ksh、command/exec）内的 $ / `。
 */
export function hasUnresolvedPathIndirection(command: string): boolean {
  // $'...' ANSI-C 引号：字面量闸看不到展开，一律当间接风险
  if (/\$'/.test(command)) return true;

  // P1 H3：`bash -c "cat $f"` —— 外层看不到引号内的 cat\b，须检查 -c 串本身
  for (const inner of extractShellDashCArgs(command)) {
    if (/\$|`/.test(inner)) return true;
  }
  // 未能抽出引号但存在 shell -c 包装且后续含 $ / ` → fail-closed
  if (SHELL_DASH_C_DETECT.test(command) && /(?:bash|sh|zsh|dash|ash|ksh|mksh|yash|fish|oksh|csh|tcsh)\b[\s\S]*-c[\s\S]*[\$`]/i.test(command)) {
    return true;
  }

  const varRe = /\$\{?(?!HOME\b)([A-Za-z_][A-Za-z0-9_]*)\}?/g;
  if (!varRe.test(command)) return false;
  // 路径向：读写工具、重定向、dd of=、source/.
  if (/(?:^|[\s;|&])(?:cat|head|tail|tee|cp|mv|rm|dd|chmod|chown|source|\.)\b/.test(command)) {
    return /\$\{?(?!HOME\b)[A-Za-z_]/.test(command);
  }
  if (/(?:>>?)\s*\$\{?(?!HOME\b)/.test(command)) return true;
  if (/\bof=\$\{?(?!HOME\b)/i.test(command)) return true;
  if (/\bgit\s+show\b/i.test(command) && /\$\{?(?!HOME\b)/.test(command)) return true;
  return false;
}

/**
 * 写目标：重定向、tee 参数、cp/mv 末参、dd of=。
 * 用于 writeRoot / 敏感写约束（含相对 `tee .env`）。
 */
export function extractBashWriteTargets(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/(?:>>?)\s*([^\s|;|&><]+)/g)) {
    pushPath(out, m[1]!);
  }
  for (const m of command.matchAll(/\bof=([^\s|;|&><]+)/gi)) {
    pushPath(out, m[1]!);
  }
  for (const m of command.matchAll(/\btee\b([^|;&]*)/gi)) {
    for (const tok of (m[1] ?? "").split(/\s+/).filter(Boolean)) {
      if (!tok.startsWith("-")) pushPath(out, tok);
    }
  }
  for (const m of command.matchAll(/\b(?:cp|mv)\b([^|;&]*)/gi)) {
    const args = (m[1] ?? "")
      .split(/\s+/)
      .map((t) => stripBashTokenNoise(t))
      .filter((t) => t && !t.startsWith("-"));
    if (args.length >= 2) pushPath(out, args[args.length - 1]!);
  }
  return [...new Set(out)];
}

function extractUrls(text: string): string[] {
  const out: string[] = [];
  const re = /https?:\/\/[^\s"'\\]+/gi;
  for (const m of text.matchAll(re)) out.push(m[0].replace(/[.,;]+$/, ""));
  const ipRe = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  for (const m of text.matchAll(ipRe)) out.push(`http://${m[0]}/`);
  if (/\bmetadata\.google\.internal\b/i.test(text)) out.push("http://metadata.google.internal/");
  return out;
}

function hostIsBlockedLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (/^localhost$/i.test(h) || /\.localhost$/i.test(h)) return true;
  if (/^metadata\.google\.internal$/i.test(h)) return true;
  // 仅对 IP 字面量用 isPrivateIp；主机名走 looksLikePublicHttpUrl / 允许名单
  if (isIP(h) !== 0) return isPrivateIp(h);
  return false;
}

function netAllowed(policy: TaskPolicy, text: string): PolicyDecision {
  if (policy.net.mode === "deny") {
    if (
      /\b(curl|wget|nc|ncat|fetch|http\.get)\b/i.test(text) ||
      /\bpython(?:3)?\s+-c\b/i.test(text) ||
      /\bnode\s+-e\b/i.test(text) ||
      extractUrls(text).length
    ) {
      return { allow: false, reason: `net=deny: blocked network-capable bash/url` };
    }
    return { allow: true };
  }
  const urls = extractUrls(text);
  if (!urls.length) return { allow: true };
  for (const url of urls) {
    try {
      const u = new URL(url);
      const host = u.hostname;
      if (hostIsBlockedLiteral(host)) {
        return { allow: false, reason: `net: private/metadata host blocked (${host})` };
      }
      if (policy.net.mode === "allowlist") {
        const allowed = policy.net.hosts ?? [];
        if (!allowed.some((h) => host === h || host.endsWith(`.${h}`))) {
          return { allow: false, reason: `net=allowlist: host not listed (${host})` };
        }
      } else if (policy.net.mode === "public-http") {
        if (!looksLikePublicHttpUrl(url)) {
          return { allow: false, reason: `net=public-http: rejected ${url}` };
        }
      }
    } catch {
      return { allow: false, reason: `net: malformed url` };
    }
  }
  return { allow: true };
}

function bashFsDecision(policy: TaskPolicy, command: string, cwd: string): PolicyDecision {
  if (commandSubstTouchesSensitive(command, cwd)) {
    return { allow: false, reason: `bash: command substitution touches sensitive path` };
  }
  const paths = extractBashPaths(command);
  for (const p of paths) {
    if (isSensitivePath(p, cwd)) {
      return { allow: false, reason: `bash: sensitive path blocked (${p})` };
    }
  }
  // 写目标（重定向 / tee / cp|mv 末参 / dd of=）必须落在 writeRoot
  const writeTargets = extractBashWriteTargets(command);
  if (/[>]{1,2}/.test(command)) {
    const redirectTargets: string[] = [];
    for (const m of command.matchAll(/(?:>>?)\s*([^\s|;|&><]+)/g)) {
      redirectTargets.push(m[1]!.replace(/^['"]|['"]$/g, ""));
    }
    if (!redirectTargets.length) {
      return { allow: false, reason: `bash: redirect without resolvable target` };
    }
  }
  for (const t of writeTargets) {
    if (isSensitivePath(t, cwd)) {
      return { allow: false, reason: `bash: write to sensitive path (${t})` };
    }
    if (!pathUnderRoots(t, policy.fs.writeRoot, cwd)) {
      return { allow: false, reason: `bash: write outside writeRoot (${t})` };
    }
  }
  // 所有路径候选（含相对 basename）resolve 后须在 readRoot
  for (const p of paths) {
    if (!pathUnderRoots(p, policy.fs.readRoot, cwd)) {
      return { allow: false, reason: `bash: path outside readRoot (${p})` };
    }
  }
  return { allow: true };
}

function bashDecision(policy: TaskPolicy, command: string, cwd: string): PolicyDecision {
  if (policy.bash === "deny") {
    return { allow: false, reason: `bash=deny` };
  }
  // P1 fail-closed：worktree-only / readonly-probe 下未解析 $var / ANSI-C 路径间接一律拒。
  // 字面量闸看不到 `$f` / `$'\x2eenv'` 的真实目标；放行即洞。deny 模式本身已全拒。
  if (
    (policy.bash === "worktree-only" || policy.bash === "readonly-probe") &&
    hasUnresolvedPathIndirection(command)
  ) {
    return {
      allow: false,
      reason: `bash=${policy.bash}: unresolved path indirection ($var / ANSI-C) denied (fail-closed)`,
    };
  }
  if (policy.bash === "readonly-probe") {
    if (READONLY_PROBE_BAD.some((re) => re.test(command))) {
      return { allow: false, reason: `bash=readonly-probe: destructive/network pattern` };
    }
    if (!READONLY_PROBE_OK.some((re) => re.test(command))) {
      return { allow: false, reason: `bash=readonly-probe: command not on probe allowlist` };
    }
  }
  if (policy.bash === "worktree-only") {
    if (WORKTREE_BASH_BAD.some((re) => re.test(command))) {
      return { allow: false, reason: `bash=worktree-only: blocked escape/network pattern` };
    }
  }
  const net = netAllowed(policy, command);
  if (!net.allow) return net;

  const fs = bashFsDecision(policy, command, cwd);
  if (!fs.allow) return fs;

  if (policy.fs.worktreeRequired) {
    const cd = command.match(/^\s*cd\s+(\S+)/);
    if (cd?.[1] && cd[1] !== "-" && !pathUnderRoots(cd[1].replace(/^['"]|['"]$/g, ""), policy.fs.writeRoot, cwd)) {
      return { allow: false, reason: `bash: cd outside writeRoot` };
    }
  }
  return { allow: true };
}

function fsToolDecision(
  policy: TaskPolicy,
  toolName: string,
  filePath: string,
  cwd: string,
  write: boolean,
): PolicyDecision {
  if (!filePath) return { allow: true };
  if (isSensitivePath(filePath, cwd)) {
    return { allow: false, reason: `${toolName}: sensitive path blocked (${filePath})` };
  }
  const roots = write ? policy.fs.writeRoot : policy.fs.readRoot;
  if (!pathUnderRoots(filePath, roots, cwd)) {
    return { allow: false, reason: `${toolName}: path outside ${write ? "writeRoot" : "readRoot"} (${filePath})` };
  }
  return { allow: true };
}

/**
 * 内置联网工具：入参常无 URL（如 web_search 的 query），net=deny 时不能只靠 URL 抽取。
 * 对齐 web_* 前缀，避免变体漏网。
 */
export function isInherentNetworkTool(toolName: string): boolean {
  const n = toolName.toLowerCase();
  return n === "web_search" || n === "web_fetch" || n.startsWith("web_");
}

/**
 * 对一次 tool_call 做 TaskPolicy 判定。deny 工具名胜出；allow 非空时仅允许名单内。
 */
export function evaluateToolCall(policy: TaskPolicy, call: ToolCallInspection): PolicyDecision {
  const name = call.toolName;
  const deny = new Set(policy.tools.deny.map((t) => t.toLowerCase()));
  if (deny.has(name.toLowerCase())) {
    return { allow: false, reason: `tools.deny: ${name}` };
  }
  if (policy.tools.allow.length) {
    const allow = new Set(policy.tools.allow.map((t) => t.toLowerCase()));
    if (!allow.has(name.toLowerCase())) {
      return { allow: false, reason: `tools.allow: ${name} not listed` };
    }
  }

  // net=deny：拦内置联网工具（fail-closed；不依赖 input 是否含 URL）
  if (policy.net.mode === "deny" && isInherentNetworkTool(name)) {
    return { allow: false, reason: `net=deny: blocked network tool ${name}` };
  }

  switch (name) {
    case "bash":
    case "powershell": {
      const command = asString(call.input.command);
      return bashDecision(policy, command, call.cwd);
    }
    case "read":
    case "grep":
    case "find":
    case "ls": {
      const p =
        pathFromInput(call.input, ["path", "file_path", "filename", "directory", "dir"]) ||
        asString(call.input.pattern) ||
        "";
      if (!pathFromInput(call.input, ["path", "file_path", "filename", "directory", "dir"])) {
        if (isSensitivePath(asString(call.input.pattern), call.cwd)) {
          return { allow: false, reason: `${name}: sensitive pattern` };
        }
        return { allow: true };
      }
      return fsToolDecision(policy, name, p, call.cwd, false);
    }
    case "write":
    case "edit": {
      const p = pathFromInput(call.input, ["path", "file_path", "filename"]);
      return fsToolDecision(policy, name, p, call.cwd, true);
    }
    default: {
      const blob = JSON.stringify(call.input);
      const net = netAllowed(policy, blob);
      if (!net.allow) return net;
      const p = pathFromInput(call.input, ["path", "file_path", "filename"]);
      if (p && isSensitivePath(p, call.cwd)) {
        return { allow: false, reason: `${name}: sensitive path` };
      }
      return { allow: true };
    }
  }
}
