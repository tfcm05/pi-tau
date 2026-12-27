/**
 * 计划 roster：把「脚本里声明了哪些 agent」投影成 UI 可以先画出来的静态行。
 *
 * 背景：顶层顺序 `await agent(...)` 的脚本，只有调用真正发生时才会产生 agent 行，
 * 于是进度面板在一次只跑一个 agent 的依赖链里永远只有一行 —— 用户看到的是
 * 「工作流只派了一个 agent」，而不是「6 个任务排队中」。`parallel()` 脚本没有这个
 * 问题（一个 tick 全提交），但依赖链没法 eager 展开。
 *
 * 本模块只做投影，不改运行状态机：roster 行不是 agent，不参与 journal / resume /
 * tally；它只是「脚本声明的全部调用」与「已派发的调用」的差集。
 *
 * 身份优先级（与运行时既有约定保持一致）：
 *  1. `args.tasks` —— 内置 plan 模板把 Tasks 段原样放进 run args，是权威清单；
 *  2. 脚本静态扫描 —— 手写脚本时读 `label` 字面量与所在 `phase`；
 *  3. 都没有 —— 空 roster，UI 退回只显示已派发行。
 */

import { scanScriptAgentCalls, type ScriptAgentCall } from "./script-scan.js";

export interface PlannedAgent {
  label: string;
  phase?: string;
  agentType?: string;
  /** 身份来源：`args.tasks` 是权威清单；`script` 只是静态字面量。 */
  source: "args" | "script";
}

export interface PlannedAgentRoster {
  rows: PlannedAgent[];
  source: "args" | "script" | "none";
  /**
   * 静态清单只是下限：脚本里有 `label: \`…\`` / `label: 'Task-' + i` 之类
   * 运行时才定的身份，或调用数量本身由运行时数据决定。UI 必须据此标注。
   */
  dynamic: boolean;
}

export interface PlannedAgentInput {
  /** run args 里的 `tasks`（内置 plan 模板路径）。 */
  tasks?: unknown;
  /** 即将执行的脚本全文。 */
  script?: string;
}

function taskLabel(value: unknown, index: number): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  return `Task-${index + 1}`;
}

function rowFromTask(task: unknown, index: number): PlannedAgent {
  const record = (task && typeof task === "object" ? task : {}) as Record<string, unknown>;
  const label = taskLabel(record.label, index);
  const agentType = typeof record.agentType === "string" && record.agentType.trim() ? record.agentType.trim() : undefined;
  return { label, agentType, source: "args" };
}

function rowFromCall(call: ScriptAgentCall): PlannedAgent {
  // 运行时 label 缺省退化成 `<phase> agent <n>`；静态侧用 `Task-<n>` 做占位，
  // 稳定且不会与真实 label 撞车。
  return {
    label: call.literalLabel ?? `Task-${call.index + 1}`,
    phase: call.phase,
    agentType: call.literalAgentType,
    source: "script",
  };
}

/**
 * 从 run 的脚本与 args 推出计划 roster。`args.tasks` 优先：它是权威清单，
 * 且不需要解析脚本文本（手写脚本的静态扫描只是字的近似）。
 */
export function derivePlannedAgents(input: PlannedAgentInput): PlannedAgentRoster {
  const tasks = Array.isArray(input.tasks) ? input.tasks : undefined;
  if (tasks && tasks.length > 0) {
    return { rows: tasks.map(rowFromTask), source: "args", dynamic: false };
  }
  const script = input.script;
  if (!script) return { rows: [], source: "none", dynamic: false };
  const scan = scanScriptAgentCalls(script);
  if (scan.calls.length === 0) return { rows: [], source: "none", dynamic: false };
  return { rows: scan.calls.map(rowFromCall), source: "script", dynamic: scan.dynamic };
}

/**
 * 计划里尚未被派发的行 = roster − 已派发行（按 label 认领，多重集扣除，
 * 因此同名 label 不会被一个实跑行抵掉两次）。
 *
 * 只比较 label：已派发行的 label 就是运行时的 `label`，而 roster 的 `label`
 * 在 `args.tasks` 路径下正是同一个字段。
 */
export function pendingPlannedAgents(
  planned: readonly PlannedAgent[] | undefined,
  dispatchedLabels: readonly string[],
): PlannedAgent[] {
  if (!planned || planned.length === 0) return [];
  const remaining = new Map<string, number>();
  for (const label of dispatchedLabels) remaining.set(label, (remaining.get(label) ?? 0) + 1);
  const pending: PlannedAgent[] = [];
  for (const row of planned) {
    const count = remaining.get(row.label) ?? 0;
    if (count > 0) remaining.set(row.label, count - 1);
    else pending.push(row);
  }
  return pending;
}
