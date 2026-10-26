/**
 * 可证明的分发（P0）：DispatchCapsule / TaskPolicy / policy.denied。
 * 与主会话 plan/host-policy 解耦——子代理单独一套卡。
 */

/** 子代理 bash：禁止 inherit-unlock（unlock 仅主会话）。 */
export type TaskBashMode = "deny" | "worktree-only" | "readonly-probe";

export type TaskNetMode = "deny" | "public-http" | "allowlist";

export interface TaskPolicy {
  taskKey: string;
  /** 稳定 id；denied 事件回指。 */
  cardId: string;
  tools: { allow: string[]; deny: string[] };
  fs: {
    readRoot: string[];
    writeRoot: string[];
    worktreeRequired: boolean;
  };
  net: { mode: TaskNetMode; hosts?: string[] };
  bash: TaskBashMode;
  tokenCeiling?: number;
}

export interface DispatchCapsule {
  v: 1;
  capsuleId: string;
  planRef: {
    planId: string;
    rev: number;
    path: string;
    contentSha256: string;
  };
  script: {
    savedName: string;
    scriptRev: number;
    scriptSha256: string;
    template: string;
  };
  budget?: { tokenBudget?: number; maxAgents?: number };
  policies: TaskPolicy[];
  issuedAt: string;
  /**
   * 签发方。写面仅用 user-approve / headless-auto / auto-dispatch；
   * yolo-auto / cascade 为历史落盘值，读路径仍计已批准（见 APPROVED_ISSUERS），禁止映射为 headless-auto。
   */
  issuer: "user-approve" | "headless-auto" | "yolo-auto" | "cascade" | "auto-dispatch";
}

/** 密封文件内容：单 task 卡 + 回指 capsule。 */
export interface SealedTaskPolicy {
  v: 1;
  capsuleId: string;
  taskKey: string;
  cardId: string;
  scriptSha256?: string;
  /** 策略卡内容哈希；gate 与内存 binding 比对防漂移。 */
  policySha256: string;
  policy: TaskPolicy;
  sealedAt: string;
}

/** journal / 事件强制字段。 */
export interface PolicyDeniedEvent {
  type: "policy.denied";
  capsuleId: string;
  taskKey: string;
  cardId: string;
  reason: string;
  toolName: string;
  at: string;
  /** P1：HMAC-SHA256 hex（对无 hmac 字段的规范 JSON）；缺省 = 未签名/旧 sidecar。 */
  hmac?: string;
}

export interface ToolCallInspection {
  toolName: string;
  input: Record<string, unknown>;
  /** 子代理 cwd（worktree 或项目根）。 */
  cwd: string;
  /** 项目根（非 worktree）；用于 readRoot 锚定。 */
  projectRoot: string;
}
