/**
 * 内置工作流模式（`deep-research`、`plan`）的共享注册表，
 * 是唯一把「模式名 + 调用方 args」解析为可运行脚本（必要时附带执行上下文，
 * 如 web 工具）的地方。两种入口——`/deep-research` 斜杠命令（commands/slash/builtin.ts）
 * 与 `workflow` 工具的 `name` 输入（commands/tools/workflow.ts）——都经此解析，
 * 路径永不漂移，每个模式只需编写一次生成脚本。
 */

import { createCodingTools, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { generateDeepResearchWorkflow } from "./research/index.js";
import { generatePlanWorkflow } from "./plan/index.js";
import { createWebTools } from "./research/index.js";
import type { WorkflowStorage } from "../../infra/persistence/saved.js";

/** 解析结果：可运行脚本及所需执行上下文（如有）。 */
export interface BuiltinWorkflowInvocation {
  script: string;
  tools?: ToolDefinition[];
  toolset?: string;
}

export interface BuiltinWorkflowDescriptor {
  /** 兼作斜杠命令名（不含开头的 `/`）。 */
  name: string;
  description: string;
  /** 为一次调用构建脚本（及执行上下文），args 非法时抛出异常。 */
  resolve(cwd: string, args: unknown): BuiltinWorkflowInvocation;
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function requireNonEmptyString(value: unknown, argName: string, patternName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Built-in workflow "${patternName}" requires args.${argName} to be a non-empty string.`);
  }
  return value;
}

/** 内置工作流模式的稳定注册表。 */
export const BUILTIN_WORKFLOWS: readonly BuiltinWorkflowDescriptor[] = [
  {
    name: "deep-research",
    description: "Research a question across the web with cross-checked sources. args: { question: string }.",
    resolve(cwd, args) {
      requireNonEmptyString(asRecord(args).question, "question", "deep-research");
      return {
        script: generateDeepResearchWorkflow(),
        // 研究型 agent 除编码工具外还需真实网页访问，运行时凭 "web-research"
        // 标签重新解析该环境（参见 WorkflowManagerOptions.toolsets）。
        tools: [...createCodingTools(cwd), ...createWebTools()],
        toolset: "web-research",
      };
    },
  },
  {
    name: "plan",
    description:
      "Plan-mode execution layer: dispatches pre-planned tasks to parallel agents. args: { tasks?: Array<{description: string, label?: string, constraints?: string, agentType?: string}>, context?: string }.",
    resolve(_cwd, _args) {
      // plan 工作流只执行 dispatch 模式，生成脚本会校验 tasks 参数（缺失即抛异常）。
      return { script: generatePlanWorkflow() };
    },
  },
];

/** 内置工作流模式名的稳定列表，按注册表顺序排列。 */
export const BUILTIN_WORKFLOW_NAMES: readonly string[] = BUILTIN_WORKFLOWS.map((w) => w.name);

export function findBuiltinWorkflow(name: string): BuiltinWorkflowDescriptor | undefined {
  return BUILTIN_WORKFLOWS.find((w) => w.name === name);
}

/**
 * 将名称解析为可运行调用：先查项目/用户的 saved 工作流，再回退到内置模式。
 * 优先级与 `infra/persistence/saved.ts` 一致（项目 > 用户），且在其之上：
 * 任一层级的 saved 工作流都优先于同名内置模式。
 */
export function resolveWorkflowInvocation(
  name: string,
  args: unknown,
  ctx: { storage: WorkflowStorage; cwd: string },
): BuiltinWorkflowInvocation | undefined {
  const saved = ctx.storage.load(name);
  if (saved) return { script: saved.script };
  const builtin = findBuiltinWorkflow(name);
  if (builtin) return builtin.resolve(ctx.cwd, args);
  return undefined;
}
