/** 规划模式 bash 只读白名单与命令安全判定。 */

import { looksLikePublicHttpUrl } from "../../infra/net/public-url.js";

// 规划模式 bash：先拦破坏性，再必须命中 SAFE 白名单（默认拒绝）。
// DESTRUCTIVE 后半段是「SAFE 会放行但选项会写盘/执行」的补丁。
const DESTRUCTIVE_PATTERNS = [
  // 文件增删改、权限、块设备
  /\brm\b/i,
  /\brmdir\b/i,
  /\bmv\b/i,
  /\bcp\b/i,
  /\bmkdir\b/i,
  /\btouch\b/i,
  /\bchmod\b/i,
  /\bchown\b/i,
  /\btee\b/i,
  /\btruncate\b/i,
  /\bdd\b/i,
  /\bshred\b/i,
  // `>` / `>>` 由 hasUnquotedRedirect 按引号外扫描，避免 `git log --format='%>'` 误伤。

  // 包管理写操作（装/卸/发版）
  /\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
  /\byarn\s+(add|remove|install|publish)/i,
  /\bpnpm\s+(add|remove|install|publish)/i,
  /\bpip\s+(install|uninstall)/i,
  /\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
  /\bbrew\s+(install|uninstall|upgrade)/i,

  // git 改仓库状态（SAFE 里的 branch 只覆盖只读，这里补 -d/-D）
  /\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)/i,

  // 提权、杀进程、关机/服务
  /\bsudo\b/i,
  /\bsu\b/i,
  /\bkill\b/i,
  /\bpkill\b/i,
  /\breboot\b/i,
  /\bshutdown\b/i,
  /\bsystemctl\s+(start|stop|restart|enable|disable)/i,

  // SAFE 会放行 curl/wget，但写文件/上传要拦（含捆绑短选项如 -LO）
  // -o/-O/--output/--output-document/-d/--data*/-T/--upload-file/-F/--form*
  /^\s*(?:curl|wget)\b[\s\S]*?(?:\s|^)(?:--(?:output(?:-document)?|data(?:-raw|-ascii|-binary|-urlencode)?|upload-file|form(?:-string)?)|-[A-Za-z]*[oOdFfT])(?:\s|$)/i,
  // SAFE 会放行 find，但 -delete/-exec/-ok 会写文件或执行任意命令
  /^\s*find\b[\s\S]*?(?:\s|^)-(?:delete|exec(?:dir)?|ok(?:dir)?)(?:\s|$)/,
  // SAFE 会放行 sed -n，但 -i / --in-place 会原地改文件
  /^\s*sed\b[\s\S]*?(?:\s|^)-(?:[A-Za-z]*i\b|-[a-z]*in-place\b)/,
  // SAFE 会放行 awk，但 system() 或管道到 shell 能跑任意命令
  /^\s*awk\b[\s\S]*?system\s*\(/,
  /^\s*awk\b[\s\S]*?\|[\s\S]*?\b(?:bash|zsh|dash|ksh|fish|tcsh|csh|ash|sh)\b/,
];

const SAFE_PATTERNS = [
  // 读文件、列目录、查环境
  /^\s*(cat|head|tail|less|more|grep|find|ls|pwd|wc|sort|uniq|diff|file|stat|du|df|tree|which|env|printenv|uname|whoami|id|jq|rg|fd|bat|eza)\b/,
  // 打印、看进程、切目录（不写文件）
  /^\s*(echo|printf|date|uptime|ps|cd)\b/,
  // git / npm 只读查询
  /^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get)/i,
  /^\s*git\s+ls-/i,
  /^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
  // 类型检查 / 看运行时版本（tsc 不带 --noEmit 会写出 .js）
  /^\s*(?:npx\s+)?tsc\s+--noEmit\b/i,
  /^\s*node\s+--version/i,
  // 只读网络拉取；写文件由破坏性补丁拦；目标 URL 另见 planNetworkFetchAllowed
  /^\s*(curl|wget)\s/i,
  // 只打印匹配行；原地编辑由 sed -i 补丁拦
  /^\s*sed\s+-n/i,
  // 文本处理；system()/管道到 shell 由 awk 补丁拦
  /^\s*awk\b/,
];

/**
 * 透明包装命令前缀：仅转发执行核心命令而不改变其语义。
 * 剥掉后核心命令仍须过 DESTRUCTIVE + SAFE 白名单，不会因包装
 * 而放宽安全性。新增包装只需在此列表追加一行。
 */
const TRANSPARENT_WRAPPERS: RegExp[] = [
  /^rtk\s+/,
  /^command(?:\s+-[pvV]+)*\s+/,
  /^nice(?:\s+-n\s+-?\d+)?\s+/,
  /^nohup\s+/,
  /^time\s+/,
];

/**
 * 循环剥除所有已知透明包装前缀，直到开头不再匹配任何包装（
 * 包装可任意叠加嵌套），列表里的每一项都保证生效。
 */
function stripTransparentWrappers(command: string): string {
  let s = command.trim();
  for (;;) {
    const before = s;
    for (const pat of TRANSPARENT_WRAPPERS) {
      s = s.replace(pat, "");
    }
    s = s.trim();
    if (s === before) break;
  }
  return s;
}

/**
 * 只豁免安全的 stderr 流操作（不写任何文件）：丢弃到 /dev/null、合并到 &1、
 * 关闭（&-）——都是只读惯用法。实际的文件重定向（`>file`、`>>file`、
 * `2>file`）仍由 DESTRUCTIVE 拦截。
 */
function stripStderrRedirections(part: string): string {
  return part.replace(/2>>?(\s*\/dev\/null|\s*\/dev\/zero|&(?:-|\d+|>|[a-zA-Z]+)|\s*-)/g, "");
}

/**
 * 抽出 `$(…)` 与反引号命令替换，作为独立子命令再跑同一套白名单。
 * 单引号内不展开（bash 字面量）；双引号内仍展开。
 */
function extractCommandSubstitutions(command: string): string[] {
  const inners: string[] = [];

  const takeDollarParen = (s: string, start: number): number => {
    let i = start + 2;
    let depth = 1;
    let q: "'" | '"' | null = null;
    while (i < s.length && depth > 0) {
      const c = s[i];
      if (q) {
        if (c === q) q = null;
        i++;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        i++;
        continue;
      }
      if (c === "$" && s[i + 1] === "(" && s[i + 2] !== "(") {
        depth++;
        i += 2;
        continue;
      }
      if (c === "(") {
        depth++;
        i++;
        continue;
      }
      if (c === ")") {
        depth--;
        i++;
        continue;
      }
      i++;
    }
    const end = depth === 0 ? i - 1 : i;
    inners.push(s.slice(start + 2, end));
    return i;
  };

  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
      i = takeDollarParen(command, i) - 1;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < command.length && command[j] !== "`") j++;
      inners.push(command.slice(i + 1, j));
      i = j;
    }
  }
  return inners;
}

/**
 * 引号感知拆分。`list`：换行、`;`、`&&`、`||`、未加引号且非 `>&` 的 `&`。
 * `pipe`：`|` / `|&`，不拆 `||`。
 */
function splitUnquoted(segment: string, kind: "list" | "pipe"): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  const push = () => {
    parts.push(cur);
    cur = "";
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    const next = segment[i + 1];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (kind === "list") {
      if (ch === "\n" || ch === "\r") {
        push();
        continue;
      }
      if (ch === ";") {
        push();
        continue;
      }
      if (ch === "&" && next === "&") {
        push();
        i++;
        continue;
      }
      if (ch === "|" && next === "|") {
        push();
        i++;
        continue;
      }
      if (ch === "&") {
        const prev = cur.trimEnd().slice(-1);
        if (prev === ">") {
          cur += ch;
          continue;
        }
        push();
        continue;
      }
    } else if (ch === "|" && next !== "|") {
      if (next === "&") i++;
      push();
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** 引号外的 `>` / `>>`（含 `&>`）视为写文件。 */
function hasUnquotedRedirect(s: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">") return true;
  }
  return false;
}


/**
 * 从 curl/wget 命令抽出目标 URL（位置参数与部分长选项）。
 * 无法可靠解析时返回 []，由调用方判为不安全。
 */
export function extractCurlWgetUrls(command: string): string[] {
  const trimmed = command.trim();
  if (!/^(?:curl|wget)\b/i.test(trimmed)) return [];
  // 配置文件 / unix socket 能绕开字面 URL 检查——直接视为无可接受目标
  if (/(?:^|\s)(?:-K|--config|--unix-socket|--abstract-unix-socket)(?:\s|=|$)/i.test(trimmed)) {
    return [];
  }
  const tokens = tokenizeShellish(trimmed);
  if (tokens.length === 0) return [];
  const urls: string[] = [];
  // 跳过命令名
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--") {
      for (let j = i + 1; j < tokens.length; j++) {
        const u = tokens[j]!;
        if (looksLikeUrlToken(u)) urls.push(stripQuotes(u));
      }
      break;
    }
    if (t.startsWith("-")) {
      // 吃掉带参短/长选项的下一个 token（粗略：已知会吞下一参的选项）
      if (/^-(?!-).*[oOdFeHAbTuA]$/.test(t) || /^(?:--(?:output(?:-document)?|header|user-agent|referer|proxy|connect-timeout|max-time|retry|output-file|directory-prefix|user|password|bind-address))$/i.test(t)) {
        i++;
      } else if (/^--[^=]+=/.test(t)) {
        // --foo=bar 已自带值
      }
      continue;
    }
    if (looksLikeUrlToken(t)) urls.push(stripQuotes(t));
  }
  return urls;
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function looksLikeUrlToken(t: string): boolean {
  const s = stripQuotes(t);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return true; // scheme:
  if (/^\/\//.test(s)) return true;
  // wget 常写裸主机/路径；含点或以 http 预感
  if (/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:[:/].*)?$/.test(s)) return true;
  return false;
}

/** 粗粒度、引号感知的空白分词（不做完整 shell 展开）。 */
function tokenizeShellish(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (cur) out.push(cur);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

/**
 * curl/wget 额外闸门：每个目标须通过同步公网 http(s) 粗检。
 * 非 curl/wget 返回 true。无 URL、file://、localhost、字面私网 → false。
 * 不做 DNS（规划钩子是同步的）；主机名解析到私网的缺口见文档。
 */
function normalizeFetchUrl(raw: string): string {
  const u = raw.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) return u; // 已有 scheme
  if (u.startsWith("//")) return `https:${u}`;
  return `https://${u}`; // wget 常见裸主机
}

export function planNetworkFetchAllowed(command: string): boolean {
  const trimmed = command.trim();
  if (!/^(?:curl|wget)\b/i.test(trimmed)) return true;
  const urls = extractCurlWgetUrls(trimmed);
  if (urls.length === 0) return false;
  return urls.every((u) => looksLikePublicHttpUrl(normalizeFetchUrl(u)));
}

function atomLooksSafe(p: string): boolean {
  const trimmed = p.trim();
  if (!trimmed) return true;
  const envRest = trimmed.match(/^env\s+(.+)$/);
  if (envRest) return isSafeCommand(envRest[1]!);
  const timeoutRest = trimmed.match(/^timeout(?:\s+--?\S+)*\s+\d+(?:\.\d+)?\s+(.+)$/);
  if (timeoutRest) return isSafeCommand(timeoutRest[1]!);
  if (hasUnquotedRedirect(trimmed)) return false;
  if (!(DESTRUCTIVE_PATTERNS.every((pat) => !pat.test(trimmed)) &&
    SAFE_PATTERNS.some((pat) => pat.test(trimmed)))) {
    return false;
  }
  // SAFE 命中后的额外闸门（curl/wget SSRF 字面量）
  return planNetworkFetchAllowed(trimmed);
}

function isSafeSegment(segment: string): boolean {
  const trimmed = stripTransparentWrappers(segment);
  if (!trimmed) return true;
  return splitUnquoted(trimmed, "pipe").every((part) => {
    const p = stripTransparentWrappers(stripStderrRedirections(part));
    return atomLooksSafe(p);
  });
}

/**
 * 剥离工具链包装前缀，还原待判断的核心命令：
 * 1. 反复剥掉前导环境变量赋值（`VAR=val;`）——任意包装链都可能注入，不依赖具体变量名，
 * 2. 再剥掉已知的透明包装前缀（见 TRANSPARENT_WRAPPERS）——仅多余转发层，列表可随环境扩充，
 * 剩余命令才拿来判只读。剥前缀不会放宽安全性：核心命令仍须过
 * DESTRUCTIVE + SAFE 白名单，且 DESTRUCTIVE 优先。
 */
function unwrapToolPrefixes(command: string): string {
  let rest = command.trim();
  // 前导 `[export] VAR=value;` 赋值（可重复；分隔符为 `;` 或空白）。
  // 值收紧为保守字符类（可加一层单/双引号）：含 `$( )`/反引号/`${ }`
  // 等可执行内容时不剥，整行交给 DESTRUCTIVE + SAFE 判定，命令替换
  // 中的破坏性命令（如 `FOO="$(rm -rf /)"; ls` 里的 rm）会被拦截。
  const envAssign = /^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[A-Za-z0-9_./:@%+-]*"|'[A-Za-z0-9_./:@%+-]*'|[A-Za-z0-9_./:@%+-]*)\s*(?:;\s*|\s+))+/;
  rest = rest.replace(envAssign, "");
  rest = stripTransparentWrappers(rest);
  return rest;
}

/**
 * 命令算安全，需要：命令替换、列表分隔后的每一段、管道每一侧都安全
 * （不含破坏性模式，且命中只读模式）。`timeout N cmd` / `env cmd` 对 cmd 递归。
 */
export function isSafeCommand(command: string): boolean {
  if (typeof command !== "string" || !command.trim()) return true;
  if (!extractCommandSubstitutions(command).every((inner) => isSafeCommand(inner))) {
    return false;
  }
  return splitUnquoted(unwrapToolPrefixes(command), "list").every(isSafeSegment);
}

/** 走 bash 只读白名单的工具名；增改只改此表。字符串精确匹配，RegExp 测全名。 */
const BASH_LIKE_TOOLS: Array<string | RegExp> = [
  "bash",
  "mcp_pi_bash",
  /(^|_)bash$/,
];

export function isBashLikeTool(toolName: string): boolean {
  return BASH_LIKE_TOOLS.some((t) => (typeof t === "string" ? t === toolName : t.test(toolName)));
}
