/**
 * 子代理 TaskPolicy 判定（独立模块，不与 plan/policy 共用判定函数）。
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
  /\bssh\b/i,
  /[>]{1,2}/,
  /\|\s*(bash|sh|zsh)\b/i,
];

/** worktree-only 也禁的逃逸 / 网络面（仍允许 worktree 内重定向，见下方 fs 检查）。 */
const WORKTREE_BASH_BAD = [
  /\|\s*(bash|sh|zsh)\b/i,
  /\b(curl|wget|nc|ncat|ssh|scp|ftp)\b/i,
  /\bpython(?:3)?\s+-c\b/i,
  /\bnode\s+-e\b/i,
  /\bperl\s+-e\b/i,
  /\bruby\s+-e\b/i,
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

/** 敏感路径：即使在 readRoot 内也拒（E1 读向量）。 */
export function isSensitivePath(filePath: string, cwd: string): boolean {
  if (!filePath) return false;
  const expanded = filePath.startsWith("~/") ? `${homedir()}/${filePath.slice(2)}` : filePath;
  const abs = isAbsolute(expanded) ? normalize(expanded) : resolve(cwd, expanded);
  const home = homedir();
  const lower = abs.toLowerCase();
  const base = abs.split(sep).pop()?.toLowerCase() ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (abs.includes(`${sep}.ssh${sep}`) || abs.endsWith(`${sep}.ssh`)) return true;
  if (lower.includes(`${sep}.gnupg${sep}`) || lower.endsWith(`${sep}.gnupg`)) return true;
  if (home && (abs === `${home}/.ssh` || abs.startsWith(`${home}/.ssh/`))) return true;
  if (abs.includes(`${sep}policies${sep}`) && abs.endsWith(".json")) {
    // 密封 TaskPolicy 路径：禁止子代理读写自己的策略卡
    if (abs.includes(`${sep}runs${sep}`) && abs.includes(`${sep}policies${sep}`)) return true;
  }
  return false;
}

/** 从 bash 命令抽取路径字面量（重定向目标 + 绝对/~ 路径）。 */
export function extractBashPaths(command: string): string[] {
  const out: string[] = [];
  for (const m of command.matchAll(/(?:>>?)\s*([^\s|;|&><]+)/g)) {
    out.push(m[1]!.replace(/^['"]|['"]$/g, ""));
  }
  for (const m of command.matchAll(/(?:^|[\s"'=`])(~?(?:\/[\w.@%+=:,-]+)+)/g)) {
    const p = m[1];
    if (p) out.push(p);
  }
  return out;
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
  const paths = extractBashPaths(command);
  for (const p of paths) {
    if (isSensitivePath(p, cwd)) {
      return { allow: false, reason: `bash: sensitive path blocked (${p})` };
    }
  }
  // 重定向目标必须落在 writeRoot（防覆写 seal / 逃逸写）
  if (/[>]{1,2}/.test(command)) {
    const targets: string[] = [];
    for (const m of command.matchAll(/(?:>>?)\s*([^\s|;|&><]+)/g)) {
      targets.push(m[1]!.replace(/^['"]|['"]$/g, ""));
    }
    if (!targets.length) {
      return { allow: false, reason: `bash: redirect without resolvable target` };
    }
    for (const t of targets) {
      if (isSensitivePath(t, cwd)) {
        return { allow: false, reason: `bash: redirect to sensitive path (${t})` };
      }
      if (!pathUnderRoots(t, policy.fs.writeRoot, cwd)) {
        return { allow: false, reason: `bash: redirect outside writeRoot (${t})` };
      }
    }
  }
  // 绝对路径读（非重定向）也须在 readRoot
  for (const p of paths) {
    const expanded = p.startsWith("~/") ? `${homedir()}/${p.slice(2)}` : p;
    if (isAbsolute(expanded) || expanded.startsWith("~")) {
      if (!pathUnderRoots(expanded, policy.fs.readRoot, cwd)) {
        return { allow: false, reason: `bash: path outside readRoot (${p})` };
      }
    }
  }
  return { allow: true };
}

function bashDecision(policy: TaskPolicy, command: string, cwd: string): PolicyDecision {
  if (policy.bash === "deny") {
    return { allow: false, reason: `bash=deny` };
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
