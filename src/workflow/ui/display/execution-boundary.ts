import { sanitizeRenderText } from "../../infra/runtime/sanitize.js";
import type { AgentBoundaryObservation, RunBoundaryObservation } from "../../infra/runtime/snapshot.js";

const UNKNOWN = "未知／无可核验记录";

function atom(value: unknown): string {
  return typeof value === "string" ? sanitizeRenderText(value).replace(/[\t\r\n]/g, " ").slice(0, 240) : "";
}

function tools(value: unknown): string {
  if (!Array.isArray(value)) return UNKNOWN;
  const names = value.map(atom).filter(Boolean);
  return names.length ? names.join(", ") : "无";
}

function runSource(value: unknown): string {
  return value === "group" ? "规则组" : value === "host" ? "宿主紧默认" : UNKNOWN;
}

function agentSource(value: unknown): string {
  return value === "settings" ? "沙箱策略" : value === "host" ? "宿主紧默认" : UNKNOWN;
}

function backend(value: unknown): string {
  switch (value) {
    case "worker": return "Worker（无 OS 隔离）";
    case "subprocess": return "子进程（不证明网络或文件系统隔离）";
    case "container": return "容器";
    default: return UNKNOWN;
  }
}

/** 这里描述的是观测到的实际启动结果，而不是宿主 bridge 的能力。 */
export function formatRunBoundary(value?: RunBoundaryObservation): string {
  const wanted = value?.orchestrator?.required;
  const started = value?.orchestrator?.started;
  const limits = started === "container" ? "（启动参数含断网及只读挂载；仅编排进程，不覆盖宿主调用）" : "";
  return `执行边界：参数来源 ${runSource(value?.source)}；编排要求 ${backend(wanted)}；实际启动 ${backend(started)}${limits}`;
}

/** 只记录在调用/尝试准入时观测到的事实。缺失既不等于被拒绝，也不等于已强制执行。 */
export function formatAgentBoundary(value?: AgentBoundaryObservation): string[] {
  if (!value) return [`Agent 执行边界：${UNKNOWN}`];
  const sandbox = value.sandbox;
  const required = value.required;
  const ws = value.workspace;
  const surface = value.toolSurface;
  const adopted = sandbox?.adopted !== false;
  // 边界说的是「给不给联网取数工具」，不是宿主级断网：真正的断网只有 container 后端。
  const net = required?.network === "deny" ? "不给联网工具" : required?.network === "public-http" ? "给联网工具（HTTP 取数）" : UNKNOWN;
  const file = surface?.fileTools === "path-checked" ? "宿主路径检查（非 OS 隔离）" : surface?.fileTools === "unavailable" ? "不可用" : UNKNOWN;
  const shell = surface?.shell === "container-admitted" ? "容器路径已准入；命令实际隔离未知" : surface?.shell === "unavailable" ? "不可用" : UNKNOWN;
  const root = atom(ws?.root) || UNKNOWN;
  const cwd = atom(ws?.cwd);
  const workspace = ws?.kind === "worktree" ? `Git 工作树 ${root}；属主 ${atom(ws.owner) || UNKNOWN}` : ws?.kind === "project" ? `共享项目 ${root}` : UNKNOWN;
  const mode = sandbox?.mode === "container" ? "容器" : sandbox?.mode === "subprocess" ? "受限子进程" : UNKNOWN;
  const image = atom(sandbox?.image) || "默认";
  const policyNet = sandbox?.net === "deny" ? "deny（不给联网工具）" : sandbox?.net === "public-http" ? "public-http（给 HTTP 取数工具）" : UNKNOWN;
  const bashMode = sandbox?.bash ?? required?.bash;
  const policyBash = bashMode === "deny" ? "禁用" : bashMode === "allow" ? "允许" : UNKNOWN;
  const permission = value.permission;
  const permissionGroup = permission ? atom(permission.group) || "default（无显式组）" : UNKNOWN;
  return [
    `Agent 执行边界（派发记录）：${adopted ? agentSource(value.source) : "未采用沙箱策略（脚本未请求 sandbox）"}`,
    `沙箱配置（派发时）：${adopted ? `后端 ${mode}；镜像 ${image}；联网 ${policyNet}；bash ${policyBash}` : "未采用"}` ,
    adopted
      ? `可读根：${tools(sandbox?.readRoots)}；可写根：${tools(sandbox?.writeRoots)}（边界范围，不表示 OS 隔离）`
      : "沙箱：未采用（不施加沙箱读写根）",
    `权限：规则组 ${permissionGroup}；生效规则 ${tools(permission?.rules)}`,
    `可用工具（派发时）：${tools(surface?.available)}`,
    `必需条件：${adopted ? net : "未采用沙箱"}；工具 ${tools(required?.tools)}${required?.worktree === true ? "；独立工作树" : ""}${required?.hostGate === true ? "；Host Gate 使用容器" : ""}`,
    `实施范围：文件工具 ${file}；Shell ${shell}`,
    `工作区：${workspace}${cwd && cwd !== root ? `；工作目录 ${cwd}` : ""}（工作区本身不提供隔离）`,
  ];
}
