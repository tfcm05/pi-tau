/**
 * `/sandbox`：查看或切换当前会话的沙箱策略。
 *
 * 无参数时在 off ↔ subprocess 之间切换；也可显式指定
 * `off | on | subprocess | container`，或用 `key=value` 修改其余策略字段
 * （mode / image / readRootExtra / writeRootExtra / net / bash）。
 * 策略只存在于当前会话内存中，不写磁盘。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { appendSlashOutput } from "../slash-output.js";
import type { SandboxMode, SandboxPolicy, SandboxPolicyStore } from "./session-policy.js";

const USAGE =
  "用法：/sandbox [off | on | subprocess | container | status | key=value ...]（无参数切换 off ↔ subprocess；" +
  "key 支持 mode / image / readRootExtra / writeRootExtra / net / bash；image= 清空镜像回默认）";

function parseMode(raw: string): SandboxMode | "toggle" | "status" | undefined {
  const text = raw.trim().toLowerCase();
  if (!text) return "toggle";
  if (text === "status") return "status";
  if (text === "on") return "subprocess";
  if (text === "off" || text === "subprocess" || text === "container") return text;
  return undefined;
}

function parseList(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(",").map((item) => item.trim());
}

/** 解析 `key=value ...`；多个键值用空白分隔。 */
function parseAssignments(raw: string): Partial<SandboxPolicy> | undefined {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.some((token) => !token.includes("="))) return undefined;
  const patch: Record<string, unknown> = {};
  for (const token of tokens) {
    const at = token.indexOf("=");
    const key = token.slice(0, at);
    const value = token.slice(at + 1);
    if (!key) return undefined;
    switch (key) {
      case "mode":
      case "net":
      case "bash":
        patch[key] = value.toLowerCase();
        break;
      case "image":
        // image= 清空当前镜像，回落到沙箱后端默认值。
        patch.image = value.trim() || undefined;
        break;
      case "readRootExtra":
      case "writeRootExtra":
        patch[key] = parseList(value);
        break;
      default:
        return undefined;
    }
  }
  return patch as Partial<SandboxPolicy>;
}

function formatPolicy(policy: SandboxPolicy): string {
  return (
    `sandbox: mode=${policy.mode} net=${policy.net} bash=${policy.bash}` +
    `${policy.image === undefined ? "" : ` image=${policy.image}`}` +
    ` readRootExtra=${JSON.stringify(policy.readRootExtra)}` +
    ` writeRootExtra=${JSON.stringify(policy.writeRootExtra)}`
  );
}

export interface SandboxCommandOptions {
  policy: SandboxPolicyStore;
}

export function registerSandboxCommand(
  pi: ExtensionAPI,
  opts: SandboxCommandOptions,
): void {
  const print = (text: string) => appendSlashOutput(pi, "sandbox", text);

  const handler = async (raw: string, ctx: ExtensionCommandContext) => {
    const current = opts.policy.get();
    const modeCommand = parseMode(raw);
    if (modeCommand !== undefined) {
      if (modeCommand === "status") {
        print(`${formatPolicy(current)}（仅当前会话）`);
        return;
      }
      const next: SandboxMode =
        modeCommand === "toggle" ? (current.mode === "off" ? "subprocess" : "off") : modeCommand;
      opts.policy.set({ mode: next });
      print(`sandbox: ${current.mode} → ${next}（仅当前会话，下次工具调用生效）`);
      return;
    }

    const patch = parseAssignments(raw);
    if (!patch) {
      ctx.ui.notify(USAGE, "warning");
      return;
    }
    if (Object.keys(patch).length === 0) {
      ctx.ui.notify(USAGE, "warning");
      return;
    }
    try {
      const next = opts.policy.set(patch);
      print(`${formatPolicy(next)}（仅当前会话，下次工具调用生效）`);
    } catch (error) {
      ctx.ui.notify(`/sandbox: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
  };

  pi.registerCommand("sandbox", {
    description:
      "当前会话沙箱策略：/sandbox [off | on | subprocess | container | status | key=value ...]（无参数切换开关）",
    getArgumentCompletions: (prefix: string) => {
      const head = prefix.trimStart().toLowerCase();
      const values = [
        "off",
        "on",
        "subprocess",
        "container",
        "status",
        "net=public-http",
        "net=deny",
        "bash=allow",
        "bash=deny",
        "image=node:22-slim",
        "image=",
        "readRootExtra=",
        "writeRootExtra=",
      ];
      return values
        .filter((value) => value.startsWith(head))
        .map((value) => ({
          value,
          label: value,
          description:
            value === "status"
              ? "显示当前会话沙箱策略"
              : value === "off"
                ? "关闭主会话沙箱"
                : value === "container"
                  ? "使用容器后端"
                  : value.startsWith("net=")
                    ? "设置联网档位"
                    : value.startsWith("bash=")
                      ? "设置 shell 档位"
                      : value === "image="
                        ? "清空容器镜像（回默认）"
                        : value.startsWith("image=")
                        ? "设置容器镜像"
                        : value.startsWith("readRootExtra=")
                          ? "设置额外只读根（逗号分隔）"
                          : value.startsWith("writeRootExtra=")
                            ? "设置额外可写根（逗号分隔）"
                            : "使用受限子进程后端",
        }));
    },
    handler,
  } as Parameters<ExtensionAPI["registerCommand"]>[1]);
}
