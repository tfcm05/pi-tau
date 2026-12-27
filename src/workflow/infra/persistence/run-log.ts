/** run 的日志文件定位与尾部读取。`/workflows logs` 与 `workflow_control logs` 共用这一份。 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { workflowProjectPaths } from "./layout.js";

/** 一次运行的日志文件（runner 追加写）。 */
export function runLogPath(cwd: string, runId: string): string {
  return join(workflowProjectPaths(cwd).runsDir, `${runId}.log`);
}

/**
 * 日志尾部：只取最后 `lines` 行，并带上「共多少行」——只给尾巴会让人以为日志就这么短。
 *
 * 读失败（权限/竞态删除）不抛：日志是诊断辅助，读不到不该让调用失败。
 */
export function readLogTail(path: string, lines: number): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return `读日志失败：${err instanceof Error ? err.message : String(err)}`;
  }
  const all = text.split("\n");
  const trailingNewline = all.at(-1) === "";
  const body = trailingNewline ? all.slice(0, -1) : all;
  const tail = body.slice(-lines);
  const header = `日志尾部 ${tail.length}/${body.length} 行 · ${path}`;
  return [header, ...tail].join("\n");
}
