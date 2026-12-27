/**
 * worktree 设置：worktree 模块自己拥有的配置类型。
 *
 * `required` 表示受管调用是否必须跑在拥有的 Git worktree 里。调用方（主会话或
 * workflow）决定是否采用；worktree 模块不读取 permission，也不套用沙箱。
 */

export interface WorktreeSettings {
  /** 受管调用是否必须在拥有的 Git worktree 里执行；缺省 false。 */
  required: boolean;
}

export function defaultWorktreeSettings(): WorktreeSettings {
  return { required: false };
}
