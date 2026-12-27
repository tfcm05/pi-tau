/**
 * 命令行规则的归一化与候选文本生成。
 *
 * 规则里的 `commandOptions` 决定怎样把一个 bash 命令拆成可供 `commandPattern`
 * 匹配的候选串：透明包装器（如 `rtk` / `command`）、前导环境变量赋值、`env`
 * 包装、stderr 重定向、`&&`/`||`/`;` 分段以及引号外管道分段都由规则自己选择。
 * 未配置时只匹配原始命令文本，保持旧规则语义不变。
 */

import type { CommandMatchOptions } from "./types.js";

const DEFAULT_OPTIONS: Required<Omit<CommandMatchOptions, "flags">> = {
  wrappers: [],
  envAssignments: false,
  env: false,
  stderrRedirects: false,
  splitSegments: false,
  splitPipes: false,
  includeRaw: true,
};

const ENV_ASSIGN =
  /^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[A-Za-z0-9_./:@%+-]*"|'[A-Za-z0-9_./:@%+-]*'|[A-Za-z0-9_./:@%+-]*)\s*(?:;\s*|\s+))+/;
const STDERR_REDIR = /2>>?(\s*\/dev\/null|\s*\/dev\/zero|&(?:-|\d+|>|[a-zA-Z]+)|\s*-)/g;
const SEGMENT_SPLIT = /\s*(?:&&|\|\||;)\s*/;

function stripWrappers(command: string, wrappers: readonly string[]): string {
  let s = command.trim();
  if (!wrappers.length) return s;
  const pats = wrappers.map((wrapper) => new RegExp(`^(?:${wrapper})`));
  for (;;) {
    const before = s;
    for (const pat of pats) {
      s = s.replace(pat, "").trim();
    }
    if (s === before) break;
  }
  return s;
}

function stripStderrRedirections(part: string): string {
  return part.replace(STDERR_REDIR, "").trim();
}

function splitOutsideQuotes(s: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "|") {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

function unwrapPrefixes(command: string, options: Required<Omit<CommandMatchOptions, "flags">>): string {
  let rest = command.trim();
  if (options.envAssignments) rest = rest.replace(ENV_ASSIGN, "");
  return stripWrappers(rest, options.wrappers);
}

/** 生成命令候选串：原始命令（可选）与按配置归一化后的各段。 */
export function commandCandidates(command: string, rawOptions: CommandMatchOptions = {}): string[] {
  const options = {
    ...DEFAULT_OPTIONS,
    ...rawOptions,
    wrappers: rawOptions.wrappers ?? DEFAULT_OPTIONS.wrappers,
  };
  const candidates: string[] = [];
  if (options.includeRaw) candidates.push(command);

  const hasNormalization =
    options.wrappers.length > 0 ||
    options.envAssignments ||
    options.env ||
    options.stderrRedirects ||
    options.splitSegments ||
    options.splitPipes;
  if (!hasNormalization) return candidates;

  const base = unwrapPrefixes(command, options);
  const segments = options.splitSegments ? base.split(SEGMENT_SPLIT) : [base];
  for (const segment of segments) {
    const trimmed = stripWrappers(segment, options.wrappers);
    if (!trimmed) continue;
    const pipeParts = options.splitPipes ? splitOutsideQuotes(trimmed) : [trimmed];
    for (const pipePart of pipeParts) {
      let p = stripWrappers(pipePart, options.wrappers);
      if (options.stderrRedirects) p = stripStderrRedirections(p);
      if (options.env) {
        const envRest = p.trim().match(/^env\s+(.+)$/);
        if (envRest) p = unwrapPrefixes(envRest[1]!, options);
      }
      if (p) candidates.push(p);
    }
  }
  return candidates;
}
