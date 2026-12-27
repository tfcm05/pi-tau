/**
 * 当前会话的沙箱策略：临时、只存在于内存，不读写任何全局或项目设置文件。
 *
 * 沙箱模块只拥有这一份策略的形状/默认值/校验与会话内存储；是否采用由调用方决定
 * （主会话看 `mode` 与 `/sandbox`，子代理由 workflow 脚本逐调用声明）。会话切换或
 * 结束时重置为紧默认：`mode: off`、项目根只读写、`net: deny`、`bash: allow`。
 */

export type SandboxMode = "off" | "subprocess" | "container";
export type SandboxNetMode = "deny" | "public-http";
export type SandboxBashMode = "deny" | "allow";

export interface SandboxPolicy {
  /** 主会话采用的后端模式；也是子代理 `sandbox: true` 时采用的后端（off 按受限子进程兜底）。 */
  mode: SandboxMode;
  /** container 后端的镜像；未写时由沙箱后端按既有环境/默认值解析。 */
  image?: string;
  /** 额外的只读根（绝对路径）；项目根本身总是可读。 */
  readRootExtra: string[];
  /** 额外的可写根（相对项目根）；项目根本身总是可写。 */
  writeRootExtra: string[];
  /** 联网工具档位；缺省 `deny`。 */
  net: SandboxNetMode;
  /** shell 档位；缺省 `allow`。 */
  bash: SandboxBashMode;
}

const MODES: ReadonlySet<string> = new Set(["off", "subprocess", "container"]);
const NET_MODES: ReadonlySet<string> = new Set(["deny", "public-http"]);
const BASH_MODES: ReadonlySet<string> = new Set(["deny", "allow"]);
const POLICY_KEYS: ReadonlySet<string> = new Set([
  "mode",
  "image",
  "readRootExtra",
  "writeRootExtra",
  "net",
  "bash",
]);

function validatePartial(input: unknown, where: string): Partial<SandboxPolicy> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${where}: 沙箱策略必须是对象`);
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!POLICY_KEYS.has(key)) throw new Error(`${where}: 未知键 ${key}`);
  }
  const out: Partial<SandboxPolicy> = {};
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== "string" || !MODES.has(raw.mode)) {
      throw new Error(`${where}: mode 必须是 off / subprocess / container`);
    }
    out.mode = raw.mode as SandboxMode;
  }
  if ("image" in raw) {
    if (raw.image === undefined) {
      // 显式传 image: undefined 表示清空镜像，回落到后端默认值。
      out.image = undefined;
    } else if (typeof raw.image !== "string" || !raw.image.trim()) {
      throw new Error(`${where}: image 必须是非空字符串（显式传 undefined 可清空）`);
    } else {
      out.image = raw.image.trim();
    }
  }
  for (const key of ["readRootExtra", "writeRootExtra"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(`${where}: ${key} 必须是非空字符串数组`);
    }
    out[key] = [...(value as string[])];
  }
  if (raw.net !== undefined) {
    if (typeof raw.net !== "string" || !NET_MODES.has(raw.net)) {
      throw new Error(`${where}: net 必须是 deny / public-http`);
    }
    out.net = raw.net as SandboxNetMode;
  }
  if (raw.bash !== undefined) {
    if (typeof raw.bash !== "string" || !BASH_MODES.has(raw.bash)) {
      throw new Error(`${where}: bash 必须是 deny / allow`);
    }
    out.bash = raw.bash as SandboxBashMode;
  }
  return out;
}

export function defaultSandboxPolicy(): SandboxPolicy {
  return {
    mode: "off",
    readRootExtra: [],
    writeRootExtra: [],
    net: "deny",
    bash: "allow",
  };
}

export function normalizeSandboxPolicy(input: unknown, where = "sandbox policy"): SandboxPolicy {
  const merged = { ...defaultSandboxPolicy(), ...validatePartial(input, where) };
  if (merged.image === undefined) delete merged.image;
  return merged;
}

function clonePolicy(policy: SandboxPolicy): SandboxPolicy {
  return {
    mode: policy.mode,
    ...(policy.image !== undefined ? { image: policy.image } : {}),
    readRootExtra: [...policy.readRootExtra],
    writeRootExtra: [...policy.writeRootExtra],
    net: policy.net,
    bash: policy.bash,
  };
}

export interface SandboxPolicyStore {
  /** 当前会话策略的只读快照。 */
  get(): SandboxPolicy;
  /** 修改当前会话策略（校验后替换内存状态）；返回新快照。 */
  set(patch: Partial<SandboxPolicy>): SandboxPolicy;
  /** 会话结束/切换时恢复紧默认。 */
  reset(): SandboxPolicy;
}

/** 创建一个会话作用域的沙箱策略存储；初始只接受合法的局部覆盖。 */
export function createSandboxPolicyStore(initial: Partial<SandboxPolicy> = {}): SandboxPolicyStore {
  let current = normalizeSandboxPolicy(initial);
  return {
    get() {
      return clonePolicy(current);
    },
    set(patch) {
      const validated = validatePartial(patch, "sandbox policy patch");
      current = normalizeSandboxPolicy({ ...current, ...validated });
      return clonePolicy(current);
    },
    reset() {
      current = defaultSandboxPolicy();
      return clonePolicy(current);
    },
  };
}
