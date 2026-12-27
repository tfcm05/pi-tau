/**
 * 斜杠桩 → hydrate 后真 handler 的转发表。
 * 仅活在重图（workflow.js）里；薄壳动态 import 后再 forward。
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SlashHandler = (args: string, ctx: any) => unknown;

const slashHandlers = new Map<string, SlashHandler>();

/** 注册真 handler，供薄壳桩在 hydrate 后转发。 */
export function trackSlashHandler(name: string, handler: SlashHandler): SlashHandler {
  slashHandlers.set(name, handler);
  return handler;
}

/** 薄壳桩在 ensureBoot 后调用。 */
export function forwardSlashHandler(name: string, args: string, ctx: unknown): unknown {
  const handler = slashHandlers.get(name);
  if (!handler) {
    throw new Error(`/${name} is still hydrating; retry in a moment`);
  }
  return handler(args, ctx);
}
