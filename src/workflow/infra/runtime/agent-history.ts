/**
 * Agent 会话历史条目：跨层共享的数据形状。
 *
 * 由 `agents/agent/history.ts` 的 `compactAgentHistory` 生产，被 workflow 运行状态、
 * 展示快照和 `infra/persistence` 的持久化记录共同消费，因此归属共用基础设施
 * （与 `agent-usage.ts` 的 `AgentUsage` 同层）。
 */

export type AgentHistoryRole = "user" | "assistant" | "tool";

export type AgentHistoryKind = "text" | "toolCall" | "toolResult" | "error";

export interface AgentHistoryEntry {
  role: AgentHistoryRole;
  kind: AgentHistoryKind;
  text: string;
  toolName?: string;
  /** 文件类工具调用携带的路径，分页器会专门渲染它。 */
  path?: string;
  /** Pi 用于展示的编辑差异（diff），取自 EditToolDetails。 */
  diff?: string;
  isError?: boolean;
  timestamp?: number;
  /** 该消息所属的持久化会话条目 id；选中它重跑时作为分叉点（pi `branch`）。 */
  entryId?: string;
  /** Pi 会话树的分支缩进，只出现在按需投影中。 */
  depth?: number;
}
