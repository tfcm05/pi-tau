import { buildSubcommandIndex, completeSecondArg, completeSubcommands, renderHelpCard, splitArgument, subUsage, type SubcommandSpec } from "./spec.js";

type Source = "runId";
type Name = "help" | "list" | "status" | "stop" | "logs" | "models" | "progress";
interface Spec extends SubcommandSpec {
  name: Name;
  completesFrom?: Source;
}
/**
 * 人保留的只有「查看、手动停止、清理与设置」；启动、续跑、保存、删除等动作由模型用
 * `workflow` / `workflow_control` 工具执行，命令面不再重复一遍。
 */
export const WORKFLOWS_SUBCOMMANDS: readonly Spec[] = [
  { name: "help", aliases: [], usage: "", summary: "显示本页" },
  { name: "list", aliases: [], usage: "", summary: "列出运行记录" },
  { name: "status", aliases: [], usage: "<id>", summary: "查看本次运行", completesFrom: "runId" },
  { name: "stop", aliases: [], usage: "<id>", summary: "停止执行，保留进度", completesFrom: "runId" },
  { name: "logs", aliases: [], usage: "<id> [lines]", summary: "查看日志尾部", completesFrom: "runId" },
  { name: "models", aliases: [], usage: "", summary: "模型档位" },
  { name: "progress", aliases: [], usage: "[compact|detailed|status|max <N>]", summary: "进度面板设置" },
];
const INDEX = buildSubcommandIndex(WORKFLOWS_SUBCOMMANDS);
export const WORKFLOWS_COMMAND_ARGUMENT_HINT = "[list|status <id>|stop <id>|logs <id>|models|progress|help]";
export const WORKFLOWS_COMMAND_DESCRIPTION = "Workflow 运行查看、停止与清理";

export type WorkflowsSlashIntent =
  | { kind: "help" | "default" | "list" | "models" }
  | { kind: "status" | "stop"; id?: string }
  | { kind: "logs"; id: string; lines: number }
  | { kind: "progress"; args: string }
  | { kind: "unknown"; sub: string }
  | { kind: "invalid"; reason: string };

export function parseWorkflowsSlashArgs(args: string): WorkflowsSlashIntent {
  const raw = args.trim();
  if (!raw) return { kind: "default" };
  const [head = "", ...rest] = raw.split(/\s+/);
  const name = INDEX.get(head.toLowerCase());
  const id = rest[0];
  switch (name) {
    case "help": case "list": case "models": return { kind: name };
    case "status": case "stop": return { kind: name, id };
    case "progress": return { kind: name, args: rest.join(" ") };
    case "logs": {
      const lines = rest[1] === undefined ? 40 : Number(rest[1]);
      if (!Number.isInteger(lines) || lines < 1) return { kind: "invalid", reason: "日志行数须为 ≥1 的整数。" };
      return { kind: name, id: id ?? "", lines };
    }
    default: return { kind: "unknown", sub: head.toLowerCase() };
  }
}

export function formatWorkflowsHelp(): string {
  return renderHelpCard("Workflow：查看运行、手动停止与清理。启动、续跑、保存等由模型用 workflow / workflow_control 工具执行；目标的设计与验收用 /goal。", [
    { usage: "/workflows", summary: "列出运行记录" },
    ...WORKFLOWS_SUBCOMMANDS.filter((s) => s.name !== "help").map((s) => ({ usage: subUsage("workflows", s), summary: s.summary })),
  ], ["历史重跑位置由模型用 workflow_control recover 选择。"]);
}
export function formatWorkflowsUsageLine(): string {
  return `用法：/workflows ${WORKFLOWS_COMMAND_ARGUMENT_HINT} · 无参数列出运行`;
}

export interface WorkflowsArgumentCompletion { value: string; label: string; description?: string }
export interface WorkflowsCompletionCandidate { value: string; description?: string }
export interface WorkflowsCompletionSources {
  runIds?: () => readonly (string | WorkflowsCompletionCandidate)[];
}
export function getWorkflowsArgumentCompletions(argumentPrefix: string, sources: WorkflowsCompletionSources = {}): WorkflowsArgumentCompletion[] | null {
  const prefix = argumentPrefix.trimStart();
  const split = splitArgument(prefix);
  const source = WORKFLOWS_SUBCOMMANDS.find((spec) => spec.name === split?.head.toLowerCase())?.completesFrom;
  let items: WorkflowsArgumentCompletion[] | null;
  if (!split) items = completeSubcommands(WORKFLOWS_SUBCOMMANDS, prefix);
  else if (!source) return null;
  else {
    try {
      const candidates = sources.runIds?.() ?? [];
      items = completeSecondArg(split.head, candidates.map((item) =>
        typeof item === "string" ? { value: item, fallbackDescription: "现有 run" } : item), split.second);
    } catch {
      return null;
    }
  }
  return items;
}
