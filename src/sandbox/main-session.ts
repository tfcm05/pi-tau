/**
 * 主会话工具沙箱：把内建 read/bash/edit/write 换成按当前会话沙箱策略动态分派的版本。
 *
 * - `policy.mode === "off"`：原样走宿主本地工具（不施加路径边界）；
 * - `subprocess` / `container`：按项目根与策略里的额外根构造沙箱边界，使用沙箱自己的
 *   read/write/edit/bash 操作；
 * - `bash: "deny"` 在采用沙箱时拒绝 bash 调用；
 * - 每次调用读取当前会话策略，因此运行中修改对下一次调用生效。
 *
 * 子代理是否采用沙箱由 workflow 脚本逐调用决定，与这里无关；策略本身也是当前会话
 * 临时状态（见 `session-policy.ts`）。
 */

import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  assertSandboxReadPath,
  assertToolSandboxReady,
  filterSensitiveGrepResult,
  buildSandboxCodingToolOptions,
  createToolSandboxContext,
  type ActiveToolSandboxMode,
} from "./tool-sandbox.js";
import type { SandboxPolicy } from "./session-policy.js";
import { resolveWorkspaceBoundary } from "./workspace.js";

export const MAIN_SESSION_SANDBOX_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
export type MainSessionSandboxToolName = (typeof MAIN_SESSION_SANDBOX_TOOL_NAMES)[number];

type AnyToolDefinition = ToolDefinition<any, any, any>;

interface HostToolSettings {
  autoResizeImages: boolean;
  commandPrefix?: string;
  shellPath?: string;
}

function readHostToolSettings(pi: ExtensionAPI): HostToolSettings {
  try {
    const settings = (pi as unknown as { getSettings?: () => Record<string, any> }).getSettings?.();
    return {
      autoResizeImages: settings?.images?.autoResize ?? true,
      commandPrefix: typeof settings?.shellCommandPrefix === "string" ? settings.shellCommandPrefix : undefined,
      shellPath: typeof settings?.shellPath === "string" ? settings.shellPath : undefined,
    };
  } catch {
    return { autoResizeImages: true };
  }
}

function buildToolDefinition(
  name: MainSessionSandboxToolName,
  cwd: string,
  host: HostToolSettings,
  operations?: ReturnType<typeof buildSandboxCodingToolOptions>,
): AnyToolDefinition {
  switch (name) {
    case "read":
      return createReadToolDefinition(cwd, {
        autoResizeImages: host.autoResizeImages,
        ...(operations?.read ?? {}),
      }) as AnyToolDefinition;
    case "bash":
      return createBashToolDefinition(cwd, {
        commandPrefix: host.commandPrefix,
        shellPath: host.shellPath,
        ...(operations?.bash ?? {}),
      }) as AnyToolDefinition;
    case "write":
      return createWriteToolDefinition(cwd, operations?.write) as AnyToolDefinition;
    case "edit":
      return createEditToolDefinition(cwd, operations?.edit) as AnyToolDefinition;
    case "grep":
      return createGrepToolDefinition(cwd) as AnyToolDefinition;
    case "find":
      return createFindToolDefinition(cwd) as AnyToolDefinition;
    case "ls":
      return createLsToolDefinition(cwd) as AnyToolDefinition;
  }
}

export interface MainSessionSandboxOptions {
  getCwd: () => string;
  getSandboxPolicy: () => SandboxPolicy;
}

/** 构造主会话的四个沙箱分派工具；测试也可直接调用后执行 execute。 */
export function createMainSessionSandboxTools(
  pi: ExtensionAPI,
  opts: MainSessionSandboxOptions,
): AnyToolDefinition[] {
  const getCwd = () => opts.getCwd();
  const getSandboxPolicy = () => opts.getSandboxPolicy();
  const readiness = new Map<string, Promise<void>>();

  const ensureReady = async (mode: ActiveToolSandboxMode, image: string | undefined) => {
    const key = `${mode}|${image ?? ""}`;
    let pending = readiness.get(key);
    if (!pending) {
      pending = assertToolSandboxReady(mode, image ? { image } : {}).catch((error) => {
        readiness.delete(key);
        throw error;
      });
      readiness.set(key, pending);
    }
    await pending;
  };

  return MAIN_SESSION_SANDBOX_TOOL_NAMES.map((name) => {
    const initial = buildToolDefinition(name, getCwd(), readHostToolSettings(pi));
    return {
      ...initial,
      async execute(
        toolCallId: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: Parameters<AnyToolDefinition["execute"]>[3],
        ctx: ExtensionToolContext,
      ) {
        const contextCwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : getCwd();
        const policy = getSandboxPolicy();
        const host = readHostToolSettings(pi);
        if (policy.mode === "off") {
          const local = buildToolDefinition(name, contextCwd, host);
          return local.execute(toolCallId, params as never, signal, onUpdate, ctx);
        }
        if (name === "bash" && policy.bash === "deny") {
          throw new Error("sandbox: bash is disabled by sandbox policy (bash: deny)");
        }
        const mode: ActiveToolSandboxMode = policy.mode;
        const image = mode === "container" ? policy.image : undefined;
        await ensureReady(mode, image);
        const resolved = resolveWorkspaceBoundary(
          { readRootExtra: policy.readRootExtra, writeRootExtra: policy.writeRootExtra },
          getCwd(),
          contextCwd,
        );
        const sandboxContext = createToolSandboxContext({
          mode,
          boundary: resolved.sandbox,
          ...(image !== undefined ? { image } : {}),
        });
        const requested = params && typeof params === "object" ? (params as { path?: unknown }).path : undefined;
        if (name === "grep" || name === "find" || name === "ls") {
          assertSandboxReadPath(
            sandboxContext,
            name,
            typeof requested === "string" ? requested : undefined,
            contextCwd,
          );
        }
        const sandboxTool = buildToolDefinition(
          name,
          contextCwd,
          host,
          buildSandboxCodingToolOptions(sandboxContext),
        );
        const result = await sandboxTool.execute(toolCallId, params as never, signal, onUpdate, ctx);
        return name === "grep"
          ? filterSensitiveGrepResult(
              result,
              typeof requested === "string" ? requested : undefined,
              sandboxContext,
              contextCwd,
            )
          : result;
      },
    } as AnyToolDefinition;
  });
}

/**
 * 注册主会话沙箱工具与 `net: deny` 的工具调用门。
 *
 * 采用沙箱且 `net: deny` 时，阻止带 `openWorldHint` 的联网工具；规则组仍独立裁决授权。
 */
export function registerMainSessionSandbox(
  pi: ExtensionAPI,
  opts: MainSessionSandboxOptions,
): void {
  for (const tool of createMainSessionSandboxTools(pi, opts)) {
    pi.registerTool(tool);
  }
  pi.on("tool_call", (event) => {
    const policy = opts.getSandboxPolicy();
    if (policy.mode === "off") return undefined;
    // 宿主可能暴露 powershell；沙箱层没有受限的 PowerShell 后端，启用沙箱时 fail-closed。
    if (event.toolName === "powershell") {
      return { block: true, reason: "sandbox: powershell 在沙箱策略下不可用（未提供受限实现）" };
    }
    if (policy.net !== "deny") return undefined;
    let info: { annotations?: { openWorldHint?: boolean } } | undefined;
    try {
      const all = (pi as unknown as { getAllTools?: () => Array<{ name: string; annotations?: { openWorldHint?: boolean } }> }).getAllTools?.();
      info = all?.find((tool) => tool.name === event.toolName);
    } catch {
      return undefined;
    }
    if (info?.annotations?.openWorldHint === true) {
      return { block: true, reason: `sandbox: ${event.toolName} 被沙箱策略 net: deny 禁止（不提供联网工具）` };
    }
    return undefined;
  });
}
