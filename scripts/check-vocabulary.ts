/**
 * 词汇门禁：检查易混淆的动词和已经淘汰的名称，术语见 `docs/i18n/glossary.md`。
 *
 * 只检查可识别的拼写。操作范围、状态和复用语义由正式规范与行为验证负责。
 *
 * 用法：`npm run vocab:check`（`--json` 打印明细）。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = process.cwd();
// `scripts` 不扫自身：本文件天生要写满禁用词才能禁用它。
// [docs] 与根 README 同样受检查，避免文档与代码用词不一致。
const SCAN_DIRS = ["src", "tests", "docs"];
const GLOSSARY_PATH = "docs/i18n/glossary.md";
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".pi", "worktrees"]);

interface Rule {
  /** 匹配「禁用词」。 */
  pattern: RegExp;
  /** 为什么禁。 */
  why: string;
  /** 该说成什么。 */
  say: string;
  /** 命中行里出现这些子串就放过（例如 stdio 的排空确实叫 drain）。 */
  exemptLine?: RegExp;
}

const RULES: Rule[] = [
  {
    pattern: /\bsuspend(?:ed|s|ing)?\b/i,
    why: "听起来像 SIGSTOP，但被中止的 attempt 并不会保留",
    say: "pause",
    // 反向用例（断言某个禁用词必须被拒）本身必须能写出这个词。
    exemptLine: /PI_SUSPEND|session_shutdown|进程挂起|永久挂起|被禁|banned|must be rejected/,
  },
  {
    pattern: /\bdrain(?:ed|s|ing)?\b/i,
    why: "队列语义下 drain 是「让在途工作自然结束」，而 detach 是立即中止",
    say: "detach（控制动词）／settle（等收尾）",
    exemptLine: /stdio|stdout|stderr|pipe|stream|管道/,
  },
  {
    pattern: /\/workflows\s+(?:pause|resume|detach|reattach|rerun|agentPause|agentResume|agentStop|approved|more)\b/,
    why: "子命令一层平铺，这些旧别名已移除",
    say: "/workflows help",
    exemptLine: /should reject|must be rejected|拒绝旧|旧命令|已移除/,
  },
  {
    pattern: /pauseRun|resumeSuspended|resolveResumeMode|resume-policy|resume-fork|resumeBarrierReached|WorkflowResumeOptions|WorkflowResumeMode|clearPermissionOnReattach/,
    why: "旧标识符名（rename 前的遗留）",
    say: "detachRun / resumeAll / resolveReplayPolicy / replay-policy / continuation / replayBarrierReached / WorkflowReattachOptions / ReplayPolicy / toolGuard / rearmToolGuardOnReattach / inherit-guard",
  },
  {
    pattern: /\bnonnon\w+/i,
    why: "批量改名时把词缀复制了一遍（non-recoverable → nonFatal 的残留），读起来是无意义的双前缀",
    say: "去掉重复前缀",
  },
  {
    pattern: /\bcascade\b/i,
    why: "「级联」没说是级联什么；会话回传后本来就继续规划，不存在这个开关",
    say: "删除该词：回传后默认继续规划，不需要独立开关",
  },
  {
    pattern:
      /\/plan loop|\bloop\s+(?:on|off)\b|\bkind:\s*"loop"|\bloop\s*:\s*(?:true|false)|\bLOOP_(?:TITLE|BODY|MODE)/,
    why: "回传后是否继续规划不是开关；会话本来就继续，只有 [WORKFLOW COMPLETE] 或 /plan exit 才停",
    say: "删除该词：规划回传不是单独的模式",
    exemptLine: /loopUntilDry|loop-until-dry|loop_until_done|bounded-semantic-retry|event loop|attempt loop/,
  },
  {
    pattern: /dispatch-perm\b|\bdispatchPerm\b/,
    why: "permission 是泛泛的词，且盘上批准记录的 issuer 本来就叫 auto-dispatch",
    say: "auto-dispatch / autoDispatch",
  },
  {
    pattern:
      /artifactTarget|artifactAction|runArtifacts|ArtifactsDeps|ArtifactTarget|ArtifactAction|\/workflows artifacts\b|\bartifacts\s+(?:worktree|sandbox|capsule)/,
    why: "artifacts 在构建语境指产物，而这些是「跑完留下的残留物」",
    say: "residueTarget / residueAction / runResidue / ResidueDeps / ResidueTarget / ResidueAction",
  },
];

/** 已被更精确名字取代的旧词。不设例外：出现即违规，防止改名回潮。 */
const LEGACY_FIELD_RULE: Rule = {
  pattern: /\b(?:resumeMode|autoResume|autoResumeAttempts|recoverable|allowPermission|inherit-unlock)\b/,
  why: "旧词，已被更精确的名字取代",
  say: "replayPolicy / autoReattach / autoReattachAttempts / 显式错误分类及控制 / toolGuard / inherit-guard",
};

interface Finding {
  file: string;
  line: number;
  word: string;
  why: string;
  say: string;
  text: string;
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (/\.(ts|md)$/.test(entry)) out.push(full);
  }
}

function checkFile(file: string, findings: Finding[]): void {
  const rel = relative(ROOT, file).split(sep).join("/");
  // 术语表自身要写出被禁的词才能定义它们。
  if (rel === GLOSSARY_PATH) return;
  const lines = readFileSync(file, "utf8").split("\n");
  for (const rule of [LEGACY_FIELD_RULE, ...RULES]) {
    for (let i = 0; i < lines.length; i += 1) {
      const text = lines[i] ?? "";
      if (rule.exemptLine?.test(text)) continue;
      const match = rule.pattern.exec(text);
      if (!match) continue;
      findings.push({ file: rel, line: i + 1, word: match[0], why: rule.why, say: rule.say, text: text.trim() });
    }
  }
}

const files: string[] = [];
for (const dir of SCAN_DIRS) walk(join(ROOT, dir), files);
files.push(join(ROOT, "README.md"));

const findings: Finding[] = [];
for (const file of files) checkFile(file, findings);

const json = process.argv.includes("--json");
if (findings.length === 0) {
  console.log(`vocab:check — ${files.length} 个文件里没有违反 ${GLOSSARY_PATH} 的用词。`);
  process.exit(0);
}

if (json) {
  console.log(JSON.stringify(findings, null, 2));
} else {
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}  「${finding.word}」→ 应说 ${finding.say}（${finding.why}）`);
    console.error(`    ${finding.text}`);
  }
  console.error(`\nvocab:check — ${findings.length} 处违反 ${GLOSSARY_PATH}（共扫 ${files.length} 个文件）。`);
}
process.exit(1);
