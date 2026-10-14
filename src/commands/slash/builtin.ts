/**
 * 内置 workflow 命令：`/deep-research`。
 *
 * 每个命令都通过 WorkflowManager 的后台路径启动其对应的 workflow——命令立即返回，
 * 进度显示在任务面板与 `/workflows` 中（任何受管运行均如普通运行一样可暂停/停止），
 * 报告在完成时经 installResultDelivery 回传到对话。若在处理器中内联运行，则会阻塞
 * 整个会话直至 workflow 结束。
 */

import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BuiltinWorkflowInvocation } from "../../workflow/patterns/builtin.js";
import { findBuiltinWorkflow } from "../../workflow/patterns/builtin.js";
import { parseCommandArgs } from "./saved.js";
import { claimCommand, isCommandRegistered } from "../registry.js";
import type { WorkflowManager } from "../../manager/index.js";
import { createWorkflowStorage, type WorkflowStorage } from "../../infra/persistence/saved.js";
import { backgroundStartNotice } from "../../ui/display/index.js";

function alreadyRegistered(pi: ExtensionAPI, name: string): boolean {
  return isCommandRegistered(pi, name);
}

/**
 * 每个**可遮蔽**内置命令的位置参数契约，镜像该内置自己如何把原始参数串映射成入参。
 *
 * 已保存的同名 shadow 必须遵守同一契约：shadow 走 `parseCommandArgs`，它只认
 * `key=value`、其余全塞进 `_`。于是 `/deep-research 如何设计限流` 会让脚本一次都
 * 收不到 `question`——而它明明声明了这个参数。
 *
 * `code-review` 刻意缺席：它内置的 `diff` 来自一次 git 采集，shadow 路径无法复现，
 * 因此 code-review 的 shadow 保持标准的 parsed-args 行为（返回 undefined）。
 */
const SHADOW_WHOLE_STRING_PRIMARY: Record<string, string> = {
  "deep-research": "question",
  "adversarial-review": "task",
};
const SHADOW_TOKENIZED_PRIMARY: Record<string, { primary: string; rest: string }> = {
  "multi-perspective": { primary: "topic", rest: "perspectives" },
  "codebase-audit": { primary: "scope", rest: "checks" },
};

export type ShadowArgsContract =
  | { kind: "whole-string"; primary: string }
  | { kind: "tokenized"; primary: string; rest: string };

/** 内置命令的位置参数契约；不做位置映射时返回 undefined。 */
export function parseArgsContractOf(name: string): ShadowArgsContract | undefined {
  const whole = SHADOW_WHOLE_STRING_PRIMARY[name];
  if (whole) return { kind: "whole-string", primary: whole };
  const tokenized = SHADOW_TOKENIZED_PRIMARY[name];
  if (tokenized) return { kind: "tokenized", primary: tokenized.primary, rest: tokenized.rest };
  return undefined;
}

/** `raw` 中是否显式给了 `key=`（显式值优先于位置映射）。 */
function hasExplicitNamedArg(raw: string, key: string): boolean {
  return new RegExp(`(?:^|\\s)${key}=`).test(raw);
}

/** 引号感知切分：与内置处理器自己的分词器一致。 */
function tokenizeArgs(raw: string): string[] {
  // 双引号/单引号内的空白不当分隔符，引号本身要剥掉。
  return (raw.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((tok) =>
    /^("[^"]*"|'[^']*')$/.test(tok) ? tok.slice(1, -1) : tok,
  );
}

/**
 * 按内置的位置参数契约把 `rawArgs` 映射进已解析的 `parsed`（就地修改）。
 *
 * 两条优先级：显式的 `key=value` 压过位置映射；用户的裸位置值压过声明的默认值。
 */
export function applyShadowPositionalArgs(name: string, parsed: Record<string, unknown>, rawArgs: string): void {
  const contract = parseArgsContractOf(name);
  if (!contract) return;
  const raw = (typeof parsed._raw === "string" ? parsed._raw.trim() : rawArgs.trim()) || rawArgs.trim();
  if (!raw) return;
  if (contract.kind === "whole-string") {
    if (!hasExplicitNamedArg(rawArgs, contract.primary)) parsed[contract.primary] = raw;
    return;
  }
  if (hasExplicitNamedArg(rawArgs, contract.primary)) return;
  const tokens = tokenizeArgs(raw);
  // 首个单元含 '=' → 具名风格调用，位置映射不适用（与任何已保存 workflow 一致）。
  if (!tokens.length || tokens[0].includes("=")) return;
  parsed[contract.primary] = tokens[0];
  if (tokens.length > 1 && parsed[contract.rest] === undefined) parsed[contract.rest] = tokens.slice(1);
}

/**
 * 通过管理器的后台路径启动内置 workflow，并告知用户查看位置。startInBackground 可能
 * 同步抛出异常（脚本解析、运行租约）——将其作为 notify 提示而非未处理错误抛出。
 * 异步失败由管理器的通用投递处理（"✗ 后台 workflow … 失败"），因此处理器侧无需 await——
 * 正是该 await 以往会挂起整个会话。
 */
function startBackground(
  manager: WorkflowManager,
  ctx: ExtensionCommandContext,
  name: string,
  script: string,
  args?: unknown,
  exec?: { tools?: ToolDefinition[]; toolset?: string },
): void {
  try {
    const { runId } = manager.startInBackground(script, args, exec ?? {});
    ctx.ui.notify(backgroundStartNotice(name, runId, ctx.mode, "报告"), "info");
  } catch (error) {
    ctx.ui.notify(`/${name} 启动失败：${error instanceof Error ? error.message : error}`, "error");
  }
}

/**
 * 按其固定的硬编码名称查找内置描述符。下方每个调用点都传入 BUILTIN_WORKFLOWS
 * 中注册的字面量名称之一，因此仅当该注册表与本文件的命令名失去同步时才会抛出——
 * 这是编程错误，而非用户输入问题（测试锁定了名称同步，见 builtin-commands.test.ts）。
 */
function requireBuiltin(name: string) {
  const found = findBuiltinWorkflow(name);
  if (!found) throw new Error(`内部错误：没有为 "${name}" 注册的内置 workflow`);
  return found;
}

/**
 * 针对给定参数解析内置脚本/执行上下文，将无效参数错误（例如仅含空白的字符串能通过
 * 处理器简单的 `!value` 检查，却过不了注册表的真实校验）以处理器自身校验所用的同类
 * 警告 notify 呈现，而非未捕获的 rejection。
 */
function resolveBuiltinOrNotify(
  name: string,
  cwd: string,
  args: unknown,
  ctx: ExtensionCommandContext,
): BuiltinWorkflowInvocation | undefined {
  try {
    return requireBuiltin(name).resolve(cwd, args);
  } catch (error) {
    ctx.ui.notify(`/${name}：${error instanceof Error ? error.message : String(error)}`, "warning");
    return undefined;
  }
}

export function registerBuiltinWorkflows(
  pi: ExtensionAPI,
  opts: {
    cwd?: string;
    manager?: WorkflowManager;
    storage?: WorkflowStorage;
    /** 实时访问器——当扩展可能在 session_start 后替换 manager/cwd 时优先使用。 */
    getManager?: () => WorkflowManager;
    getCwd?: () => string;
    getStorage?: () => WorkflowStorage;
  },
): void {
  const getManager = (): WorkflowManager => {
    const m = opts.getManager?.() ?? opts.manager;
    if (!m) throw new Error("registerBuiltinWorkflows：没有 WorkflowManager");
    return m;
  };
  const getCwd = () => opts.getCwd?.() ?? opts.cwd ?? process.cwd();
  const getStorage = () => opts.getStorage?.() ?? opts.storage ?? createWorkflowStorage(getCwd());

  function runSavedShadowIfPresent(name: string, rawArgs: string, ctx: ExtensionCommandContext): boolean {
    const saved = getStorage().load(name);
    if (!saved) return false;
    const parsed = parseCommandArgs(rawArgs, saved.parameters);
    applyShadowPositionalArgs(name, parsed, rawArgs);
    startBackground(getManager(), ctx, name, saved.script, parsed);
    return true;
  }

  if (!alreadyRegistered(pi, "deep-research")) {
    pi.registerCommand("deep-research", {
      description: "通过交叉核对的来源在网页上研究一个问题",
      async handler(args: string, ctx: ExtensionCommandContext) {
        if (runSavedShadowIfPresent("deep-research", args, ctx)) return;
        const question = args.trim();
        if (!question) return ctx.ui.notify("用法：/deep-research <问题>", "warning");
        // 经共享内置注册表（workflow/patterns/builtin.ts）解析，确保本命令与 workflow 工具
        // 的 `name` 输入对同一模式始终运行完全相同的生成脚本与执行上下文（工具/工具集）。
        const resolved = resolveBuiltinOrNotify("deep-research", getCwd(), { question }, ctx);
        if (!resolved) return;
        startBackground(
          getManager(),
          ctx,
          "deep-research",
          resolved.script,
          { question },
          {
            tools: resolved.tools,
            toolset: resolved.toolset,
          },
        );
      },
    });
    claimCommand(pi, "deep-research", "builtin");
  }

}
