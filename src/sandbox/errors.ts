/**
 * 沙箱层的错误类型。
 *
 * 沙箱是底层，不能借用 workflow 的错误类型；这里只需要「这是沙箱配置/环境问题、
 * 重试解决不了」这一条语义。上层捕获时按 `SandboxError` 判，不用管具体来路。
 */

export class SandboxError extends Error {
  /** 重试也解决不了（配置/环境本身不成立）。 */
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}
