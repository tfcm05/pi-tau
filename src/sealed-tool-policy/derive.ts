/**
 * 从计划任务推导默认 TaskPolicy。
 * 默认偏紧：net=deny、bash=worktree-only、敏感路径不进 readRoot。
 */

import { createHash, randomUUID } from "node:crypto";
import type { PlannedDispatchTask } from "../plan/parse/parse.js";
import type { TaskPolicy } from "./types.js";

/** 与内置 plan 脚本 label 对齐：Task-1 … */
export function taskKeyForIndex(index: number, task?: PlannedDispatchTask): string {
  if (task?.label?.trim()) return task.label.trim();
  return `Task-${index + 1}`;
}

function cardIdFor(taskKey: string, description: string): string {
  const h = createHash("sha256").update(`${taskKey}\0${description}`).digest("hex").slice(0, 12);
  return `card-${h}`;
}

/**
 * 默认策略卡：编码任务偏 worktree；网络默认 deny（对抗毒计划外联）。
 * deny 名单与粗层 excludeTools 纵深一致，但不是主闸。
 */
export function deriveTaskPolicies(
  tasks: PlannedDispatchTask[],
  options: { projectRoot: string; worktreeRequired?: boolean } = { projectRoot: "." },
): TaskPolicy[] {
  const root = options.projectRoot;
  const worktreeRequired = options.worktreeRequired ?? false;
  return tasks.map((task, i) => {
    const taskKey = taskKeyForIndex(i, task);
    return {
      taskKey,
      cardId: cardIdFor(taskKey, task.description),
      tools: {
        allow: [],
        deny: ["workflow", "workflow_control"],
      },
      fs: {
        readRoot: [root],
        writeRoot: [root],
        worktreeRequired,
      },
      net: { mode: "deny" },
      bash: "worktree-only",
    };
  });
}

/** 测试/对抗 fixture 用：显式收紧 readRoot，排除密钥路径语义由 enforce 处理。 */
export function tightResearchPolicy(taskKey: string, projectRoot: string): TaskPolicy {
  return {
    taskKey,
    cardId: `card-${randomUUID().slice(0, 8)}`,
    tools: { allow: [], deny: ["workflow", "workflow_control"] },
    fs: { readRoot: [projectRoot], writeRoot: [projectRoot], worktreeRequired: false },
    net: { mode: "public-http" },
    bash: "readonly-probe",
  };
}
