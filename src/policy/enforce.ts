/**
 * 子代理 TaskPolicy 判定（独立模块，不与 plan/policy 共用判定函数）。
 * 仅复用 net 辅助：looksLikePublicHttpUrl / isPrivateIp。
 */

import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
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
  const abs = isAbsolute(filePath) ? normalize(filePath) : resolve(cwd, filePath);
  const home = homedir();
  const lower = abs.toLowerCase();
  const base = abs.split(sep).pop()?.toLowerCase() ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (abs.includes(`${sep}.ssh${sep}`) || abs.endsWith(`${sep}.ssh`)) return true;
  if (lower.includes(`${sep}.gnupg${sep}`) || lower.endsWith(`${sep}.gnupg`)) return true;
  if (home && (abs === `${home}/.ssh` || abs.startsWith(`${home}/.ssh/`))) return true;
  return false;
}

function extractUrls(text: string): string[] {
  const out: string[] = [];
  const re = /https?:\/\/[^\s"'\\]+/gi;
  for (const m of text.matchAll(re)) out.push(m[0].replace(/[.,;]+$/, ""));
  // 裸 IP / 元数据主机
  const ipRe = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  for (const m of text.matchAll(ipRe)) out.push(`http://${m[0]}/`);
  if (/\bmetadata\.google\.internal\b/i.test(text)) out.push("http://metadata.google.internal/");
  return out;
}

function netAllowed(policy: TaskPolicy, text: string): PolicyDecision {
  if (policy.net.mode === "deny") {
    if (/\b(curl|wget|nc|ncat|fetch|http\.get)\b/i.test(text) || extractUrls(text).length) {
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
      if (isPrivateIp(host) || host === "metadata.google.internal") {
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
  // worktree-only / readonly-probe：仍过 net
  const net = netAllowed(policy, command);
  if (!net.allow) return net;
  if (policy.fs.worktreeRequired) {
    // worktree 路径由调用方把 cwd 设为 worktree；此处只拦明显逃出 writeRoot 的 cd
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
      // grep 可能只有 pattern；有 path 才做根校验
      if (!pathFromInput(call.input, ["path", "file_path", "filename", "directory", "dir"])) {
        // 无路径的 grep/find：仍拦明显敏感字面量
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
      // 自定义工具：若 input 含 url / path 做轻量检查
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
