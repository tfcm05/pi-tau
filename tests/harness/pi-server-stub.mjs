/**
 * `@earendil-works/pi-server` 的测试侧替身。
 *
 * pi-coding-agent 的 `dist/experimental/server.js` 无条件 import
 * `@earendil-works/pi-server` 与 `@earendil-works/pi-server/unix`，而该包既不在
 * 它的 dependencies 也不在 optionalDependencies 里，因此任何在裸 Node 下加载
 * SDK 入口的测试都会 ERR_MODULE_NOT_FOUND。本扩展从不使用实验性 server，
 * 这里只补上被引用到的名字：错误类需可 instanceof，两个函数一旦被真正调用
 * 就报错（不会发生——调用方是 server 启动路径）。
 *
 * 注意：只做这一件事。SDK 其余导出（defineTool、ModelRegistry 等）走真实实现，
 * 免得把被测行为替成假的。
 */

class StubError extends Error {}

export class ServerError extends StubError {
  constructor(message) {
    super(message);
    this.name = "ServerError";
  }
}

export class SessionAmbiguousError extends StubError {
  constructor(message) {
    super(message);
    this.name = "SessionAmbiguousError";
  }
}

export class SessionNotFoundError extends StubError {
  constructor(message) {
    super(message);
    this.name = "SessionNotFoundError";
  }
}

function unavailable(name) {
  return () => {
    throw new Error(`@earendil-works/pi-server 测试替身：${name}() 未被本扩展使用，不提供实现`);
  };
}

export const createUnixServer = unavailable("createUnixServer");
export const getUnixSocketPath = unavailable("getUnixSocketPath");

export default {
  ServerError,
  SessionAmbiguousError,
  SessionNotFoundError,
  createUnixServer,
  getUnixSocketPath,
};
