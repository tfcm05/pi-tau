/**
 * 从 bash 命令里提取“作用对象”（会写 / 删 / 改的文件路径），用于规则里可选的
 * `match.commandPaths` 路径范围判定。
 *
 * 只对少数能明确区分选项与路径参数的文件操作命令做解析（rm / rmdir / unlink /
 * shred / truncate / chmod / chown / chgrp）。遇到不认识的命令、未知选项、嵌套
 * shell、命令替换、重定向、变量展开等情况一律返回 `unresolved`，让规则不命中、
 * 继续走询问——宁可多问一句，不因为解析不出来就当路径在项目内。
 */

import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandMatchOptions } from "./rules/types.js";

export interface ExtractedCommandTargets {
  /** 整条命令是否全部由已支持的文件操作命令段组成，且都成功解析。 */
  supported: boolean;
  /** 是否遇到无法安全解析的成分（包装器外的未知命令、变量、重定向等）。 */
  unresolved: boolean;
  /** 解析出的绝对路径（已尽量解析符号链接）。 */
  paths: string[];
}

const ENV_ASSIGN =
  /^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[A-Za-z0-9_./:@%+-]*"|'[A-Za-z0-9_./:@%+-]*'|[A-Za-z0-9_./:@%+-]*)\s*(?:;\s*|\s+))+/;
const STDERR_REDIR = /2>>?(\s*\/dev\/null|\s*\/dev\/zero|&(?:-|\d+|>|[a-zA-Z]+)|\s*-)/g;

function failed(): ExtractedCommandTargets {
  return { supported: false, unresolved: true, paths: [] };
}

function stripPrefixes(segment: string, options: CommandMatchOptions | undefined): string {
  let s = segment.trim();
  const wrappers = options?.wrappers ?? [];
  const pats = wrappers.map((wrapper) => new RegExp(`^(?:${wrapper})`));
  for (;;) {
    const before = s;
    if (options?.envAssignments) s = s.replace(ENV_ASSIGN, "").trim();
    for (const pat of pats) s = s.replace(pat, "").trim();
    if (options?.env) {
      const envRest = s.match(/^env\s+(.+)$/s);
      if (envRest) s = envRest[1]!.trim();
    }
    if (s === before) break;
  }
  return s;
}

interface SegmentSplit {
  ok: boolean;
  segments: string[];
}

function splitSegments(command: string): SegmentSplit {
  const segments: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (cur.trim()) segments.push(cur);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      cur += c;
      if (c === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i]!;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "\\") {
      cur += c;
      if (i + 1 < command.length) cur += command[++i]!;
      continue;
    }
    if ((c === "&" && command[i + 1] === "&") || (c === "|" && command[i + 1] === "|")) {
      i++;
      push();
      continue;
    }
    if (c === ";" || c === "\n" || c === "|") {
      push();
      continue;
    }
    cur += c;
  }
  if (quote) return { ok: false, segments: [] };
  push();
  if (!segments.length) return { ok: false, segments: [] };
  return { ok: true, segments };
}

interface TokenResult {
  ok: boolean;
  tokens: string[];
}

function tokenize(segment: string): TokenResult {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (has) tokens.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (quote) {
      if (c === quote) {
        quote = null;
        has = true;
        continue;
      }
      if (quote === '"' && c === "\\") {
        if (i + 1 >= segment.length) return { ok: false, tokens: [] };
        cur += segment[++i]!;
        has = true;
        continue;
      }
      if (c === "$" || c === "`" || c.charCodeAt(0) < 0x20) return { ok: false, tokens: [] };
      cur += c;
      has = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= segment.length) return { ok: false, tokens: [] };
      cur += segment[++i]!;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    if (c === "$" || c === "`" || c === ">" || c === "<" || c === "(" || c === ")" || c === "&" || c === "#") {
      return { ok: false, tokens: [] };
    }
    cur += c;
    has = true;
  }
  if (quote) return { ok: false, tokens: [] };
  push();
  return { ok: tokens.length > 0, tokens };
}

/** rm / rmdir / unlink：这些命令没有带值的选项，所有非选项参数都是目标。 */
function parseSimpleTargets(tokens: readonly string[]): string[] | null {
  const targets: string[] = [];
  let end = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!end && t === "--") {
      end = true;
      continue;
    }
    if (!end && t.startsWith("-") && t !== "-") continue;
    if (!t) return null;
    targets.push(t);
  }
  return targets.length > 0 ? targets : null;
}

interface OptionSpec {
  shortValue: string;
  longValue: readonly string[];
  shortBoolean: string;
  longBoolean: readonly string[];
}

/** shred / truncate：按已知选项表剥离选项（带值选项可能吃掉下一个 token）。 */
function parseOptionTargets(tokens: readonly string[], spec: OptionSpec): string[] | null {
  const targets: string[] = [];
  let end = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!end && t === "--") {
      end = true;
      continue;
    }
    if (!end && t.startsWith("--")) {
      if (!t.slice(2)) return null;
      const [name, ...rest] = t.slice(2).split("=");
      if (spec.longValue.includes(name!)) {
        if (rest.length === 0) {
          i++;
          if (i >= tokens.length) return null;
        }
        continue;
      }
      if (spec.longBoolean.includes(name!)) continue;
      return null;
    }
    if (!end && t.startsWith("-") && t !== "-") {
      const chars = t.slice(1);
      if (!chars) return null;
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j]!;
        if (spec.shortValue.includes(ch)) {
          if (j === chars.length - 1) {
            i++;
            if (i >= tokens.length) return null;
          }
          break;
        }
        if (!spec.shortBoolean.includes(ch)) return null;
      }
      continue;
    }
    if (!t) return null;
    targets.push(t);
  }
  return targets.length > 0 ? targets : null;
}

/** chmod / chown / chgrp：先跳过选项，再跳过 mode / owner，剩下的都是路径参数。 */
function parsePermissionTargets(tokens: readonly string[]): string[] | null {
  const targets: string[] = [];
  let modeSeen = false;
  let end = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!end && t === "--") {
      end = true;
      continue;
    }
    if (!modeSeen && !end) {
      if (t.startsWith("--")) {
        const name = t.slice(2);
        if (name === "reference" || name.startsWith("reference=")) return null;
        if (["recursive", "verbose", "silent", "quiet", "changes", "preserve-root", "no-preserve-root"].includes(name)) continue;
        return null;
      }
      if (t.startsWith("-") && t !== "-") {
        if (/^-[Rvfhc]+$/.test(t)) continue;
        // chmod 的符号模式可以是 -x / -w / -r 这类，当作 mode 而不是选项。
        modeSeen = true;
        continue;
      }
      modeSeen = true;
      continue;
    }
    if (!end && t.startsWith("-") && t !== "-") return null;
    if (!t) return null;
    targets.push(t);
  }
  if (!modeSeen || targets.length === 0) return null;
  return targets;
}

function targetsForCommand(tokens: readonly string[]): string[] | null {
  const command = tokens[0]!;
  switch (command) {
    case "rm":
    case "rmdir":
    case "unlink":
      return parseSimpleTargets(tokens);
    case "shred":
      return parseOptionTargets(tokens, {
        shortValue: "ns",
        longValue: ["iterations", "size", "random-source"],
        shortBoolean: "uzvxf",
        longBoolean: ["remove", "zero", "verbose", "exact", "force", "help", "version"],
      });
    case "truncate":
      return parseOptionTargets(tokens, {
        shortValue: "sr",
        longValue: ["size", "reference"],
        shortBoolean: "co",
        longBoolean: ["no-create", "io-blocks", "help", "version"],
      });
    case "chmod":
    case "chown":
    case "chgrp":
      return parsePermissionTargets(tokens);
    default:
      return null;
  }
}

/** 尽量解析符号链接；目标不存在时沿最近的已存在父目录解析，避免 symlink 逃出项目。 */
function realpathLoose(path: string): string {
  const abs = resolve(path);
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** 提取命令作用对象路径；无法确认时返回 unresolved，不会猜测。 */
export function extractCommandTargets(
  command: string,
  cwd: string,
  options?: CommandMatchOptions,
): ExtractedCommandTargets {
  const split = splitSegments(command);
  if (!split.ok) return failed();
  const paths: string[] = [];
  for (const segment of split.segments) {
    let stripped = stripPrefixes(segment, options);
    if (options?.stderrRedirects) stripped = stripped.replace(STDERR_REDIR, "").trim();
    if (!stripped) return failed();
    const tok = tokenize(stripped);
    if (!tok.ok) return failed();
    const commandName = tok.tokens[0]!;
    if (commandName.includes("/") || commandName.includes("\\") || commandName.includes("*") || commandName.startsWith("-")) {
      return failed();
    }
    const targets = targetsForCommand(tok.tokens);
    if (!targets) return failed();
    for (const target of targets) {
      if (target.startsWith("~")) return failed();
      paths.push(realpathLoose(resolve(cwd, target)));
    }
  }
  return { supported: true, unresolved: false, paths: [...new Set(paths)] };
}
