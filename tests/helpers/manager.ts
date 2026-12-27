/** 测试用管理器：临时目录 + 会话文件 + 可注入的 agent 运行器。 */

import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowManager } from "../../src/workflow/manager/index.js";
import type { WorkflowAgentRunner } from "../../src/workflow/types.js";

export interface TestManagerOptions {
  /** 假 agent；省略则用真实子 agent 会话。 */
  agent?: WorkflowAgentRunner;
  /** 复用一个已存在的目录；省略则新建临时目录。 */
  cwd?: string;
  sessionId?: string;
  /** 临时目录前缀，便于辨识残留。 */
  prefix?: string;
}

export interface TestManager {
  manager: WorkflowManager;
  dir: string;
  sessionId: string;
}

export function newTestManager(options: TestManagerOptions = {}): TestManager {
  const dir = options.cwd ?? mkdtempSync(join(tmpdir(), options.prefix ?? "pdw-"));
  const sessionId = options.sessionId ?? `case-${randomUUID().slice(0, 8)}`;
  const manager = new WorkflowManager({
    cwd: dir,
    sessionId,
    sessionFile: join(dir, `${sessionId}.jsonl`),
    agent: options.agent,
    persistAgentSessions: false,
  });
  return { manager, dir, sessionId };
}
