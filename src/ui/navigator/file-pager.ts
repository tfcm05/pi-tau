/**
 * 只读打开 runs/<runId>.log / .policy.jsonl，以及密封 policies/<taskKey>.json。
 * 密封 + O_NOFOLLOW；大文件尾部。不校验 HMAC；不写盘；不改门闩。
 */
import { constants as fsConstants, promises as fsp } from "node:fs";
import { basename, join } from "node:path";
import { workflowProjectPaths } from "../../infra/persistence/paths.js";
import { RUN_ID_PATTERN } from "../../infra/persistence/run.js";
import { safePolicyFileStem } from "../../sealed-tool-policy/seal.js";

/** sidecar：扁平 .log / .policy.jsonl；sealedPolicy：runs/<id>/policies/<safe>.json */
export type FilePagerKind = "log" | "policy" | "sealedPolicy";
export type SidecarPagerKind = "log" | "policy";

export const FILE_PAGER_TAIL_BYTES = 256 * 1024;

export type FilePagerOpenOk = {
  ok: true;
  runId: string;
  kind: FilePagerKind;
  title: string;
  lines: string[];
  /** 是否因超过尾部上限而只读了尾部。 */
  tailed: boolean;
};

export type FilePagerOpenErr = { ok: false; reason: string };

export type FilePagerOpenResult = FilePagerOpenOk | FilePagerOpenErr;

function extensionFor(kind: SidecarPagerKind): string {
  return kind === "log" ? ".log" : ".policy.jsonl";
}

function expectedBasename(runId: string, kind: SidecarPagerKind): string {
  return `${runId}${extensionFor(kind)}`;
}

/**
 * 密封只读打开。runsDir 自身可为 symlink（用 realpath 作前缀）；文件本身拒 symlink（O_NOFOLLOW）。
 */
export async function openRunSidecarFile(options: {
  cwd: string;
  runId: string;
  kind: SidecarPagerKind;
}): Promise<FilePagerOpenResult> {
  const { cwd, runId, kind } = options;
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    return { ok: false, reason: "非法 runId" };
  }
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const expected = expectedBasename(runId, kind);
  const lexical = join(runsDir, expected);
  if (basename(lexical) !== expected) {
    return { ok: false, reason: "路径非法" };
  }

  let fh: fsp.FileHandle | undefined;
  try {
    // 可选预检：非常规文件早失败（不能替代 O_NOFOLLOW）
    try {
      const pre = await fsp.lstat(lexical);
      if (!pre.isFile() || pre.isSymbolicLink()) {
        return { ok: false, reason: pre.isSymbolicLink() ? "拒绝 symlink" : "不是常规文件" };
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      if (code === "ENOENT") return { ok: false, reason: "文件不存在" };
      // 继续尝试 open（权限等由 open 报）
    }

    fh = await fsp.open(lexical, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "不是常规文件" };
    }

    let runsReal: string;
    let fileReal: string;
    try {
      runsReal = await fsp.realpath(runsDir);
      fileReal = await fsp.realpath(lexical);
    } catch {
      return { ok: false, reason: "无法解析路径" };
    }
    const prefix = runsReal.endsWith("/") ? runsReal : `${runsReal}/`;
    if (!(fileReal === join(runsReal, expected) || fileReal.startsWith(prefix))) {
      return { ok: false, reason: "路径越界" };
    }
    if (basename(fileReal) !== expected) {
      return { ok: false, reason: "basename 不符" };
    }

    const size = st.size;
    let buf: Buffer;
    let tailed = false;
    let fromByte = 0;
    if (size > FILE_PAGER_TAIL_BYTES) {
      tailed = true;
      fromByte = size - FILE_PAGER_TAIL_BYTES;
      buf = Buffer.alloc(FILE_PAGER_TAIL_BYTES);
      const { bytesRead } = await fh.read(buf, 0, FILE_PAGER_TAIL_BYTES, fromByte);
      if (bytesRead < buf.length) buf = buf.subarray(0, bytesRead);
    } else {
      buf = Buffer.alloc(size);
      if (size > 0) {
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        if (bytesRead < buf.length) buf = buf.subarray(0, bytesRead);
      }
    }

    // UTF-8；损坏字节替换
    let text = buf.toString("utf8");
    const notes: string[] = [];
    if (tailed) {
      notes.push("仅显示尾部 256 KiB");
      // 丢弃首条不完整行（切片非文件头）
      const nl = text.indexOf("\n");
      if (nl === -1) {
        notes.push("可能截断");
      } else {
        text = text.slice(nl + 1);
      }
    }

    const bodyLines = text.length === 0 ? [] : text.split("\n");
    const lines = [...notes.map((n) => `【${n}】`), ...bodyLines];
    const title = kind === "log" ? `${runId}.log` : `${runId}.policy.jsonl`;
    return { ok: true, runId, kind, title, lines, tailed };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
    if (code === "ELOOP" || code === "EMLINK") return { ok: false, reason: "拒绝 symlink" };
    if (code === "ENOENT") return { ok: false, reason: "文件不存在" };
    return { ok: false, reason: err instanceof Error ? err.message : "读取失败" };
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 只读打开密封 TaskPolicy：`runs/<runId>/policies/<safe>.json`。
 * 不复用扁平 sidecar 的 basename 规则；不校验 HMAC。
 */
export async function openSealedPolicyFile(options: {
  cwd: string;
  runId: string;
  taskKey: string;
}): Promise<FilePagerOpenResult> {
  const { cwd, runId, taskKey } = options;
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    return { ok: false, reason: "非法 runId" };
  }
  if (typeof taskKey !== "string" || !taskKey.trim()) {
    return { ok: false, reason: "缺 taskKey" };
  }
  // X1：写入允许 label 含 /；用 stem 定位文件，再校验卡内 taskKey 精确相等
  if (taskKey.trim() === ".." || taskKey.includes("\0")) {
    return { ok: false, reason: "非法 taskKey" };
  }
  const safe = safePolicyFileStem(taskKey);
  const expected = `${safe}.json`;
  const runsDir = workflowProjectPaths(cwd).runsDir;
  const runDir = join(runsDir, runId);
  const policiesDir = join(runDir, "policies");
  const lexical = join(policiesDir, expected);
  if (basename(lexical) !== expected) {
    return { ok: false, reason: "路径非法" };
  }

  let fh: fsp.FileHandle | undefined;
  try {
    try {
      const pre = await fsp.lstat(lexical);
      if (!pre.isFile() || pre.isSymbolicLink()) {
        return { ok: false, reason: pre.isSymbolicLink() ? "拒绝 symlink" : "不是常规文件" };
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
      if (code === "ENOENT") return { ok: false, reason: "文件不存在" };
    }

    fh = await fsp.open(lexical, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile()) {
      return { ok: false, reason: "不是常规文件" };
    }

    let runsReal: string;
    let runDirReal: string;
    let policiesReal: string;
    let fileReal: string;
    try {
      runsReal = await fsp.realpath(runsDir);
      runDirReal = await fsp.realpath(runDir);
      policiesReal = await fsp.realpath(policiesDir);
      fileReal = await fsp.realpath(lexical);
    } catch {
      return { ok: false, reason: "无法解析路径" };
    }
    const expectedRunDir = join(runsReal, runId);
    if (runDirReal !== expectedRunDir) {
      return { ok: false, reason: "run 目录越界" };
    }
    if (policiesReal !== join(runDirReal, "policies")) {
      return { ok: false, reason: "policies 目录越界" };
    }
    const prefix = policiesReal.endsWith("/") ? policiesReal : `${policiesReal}/`;
    if (!(fileReal === join(policiesReal, expected) || fileReal.startsWith(prefix))) {
      return { ok: false, reason: "路径越界" };
    }
    if (basename(fileReal) !== expected) {
      return { ok: false, reason: "basename 不符" };
    }

    const size = st.size;
    let buf: Buffer;
    let tailed = false;
    if (size > FILE_PAGER_TAIL_BYTES) {
      tailed = true;
      const fromByte = size - FILE_PAGER_TAIL_BYTES;
      buf = Buffer.alloc(FILE_PAGER_TAIL_BYTES);
      const { bytesRead } = await fh.read(buf, 0, FILE_PAGER_TAIL_BYTES, fromByte);
      if (bytesRead < buf.length) buf = buf.subarray(0, bytesRead);
    } else {
      buf = Buffer.alloc(size);
      if (size > 0) {
        const { bytesRead } = await fh.read(buf, 0, size, 0);
        if (bytesRead < buf.length) buf = buf.subarray(0, bytesRead);
      }
    }

    let text = buf.toString("utf8");
    if (!tailed) {
      try {
        const parsed = JSON.parse(text) as { taskKey?: string };
        if (typeof parsed.taskKey === "string" && parsed.taskKey !== taskKey) {
          return {
            ok: false,
            reason: `密封卡 taskKey 不符（文件为 ${JSON.stringify(parsed.taskKey)}）`,
          };
        }
      } catch {
        // 非 JSON：仍只读展示
      }
    }
    const notes: string[] = ["密封 TaskPolicy（只读；不是 HMAC 校验；不是 .policy.jsonl）"];
    if (tailed) {
      notes.push("仅显示尾部 256 KiB");
      const nl = text.indexOf("\n");
      if (nl === -1) notes.push("可能截断");
      else text = text.slice(nl + 1);
    }
    const bodyLines = text.length === 0 ? [] : text.split("\n");
    const lines = [...notes.map((n) => `【${n}】`), ...bodyLines];
    return {
      ok: true,
      runId,
      kind: "sealedPolicy",
      title: `policies/${expected}`,
      lines,
      tailed,
    };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
    if (code === "ELOOP" || code === "EMLINK") return { ok: false, reason: "拒绝 symlink" };
    if (code === "ENOENT") return { ok: false, reason: "文件不存在" };
    return { ok: false, reason: err instanceof Error ? err.message : "读取失败" };
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {
        /* ignore */
      }
    }
  }
}

/** MVP：仅显式 taskKey / denied.taskKey / taskKeyCost；不用 label 回退（S6）。 */
export function resolveSealedPolicyTaskKey(input: {
  timelineCursor?: number;
  timeline?: ReadonlyArray<{ kind?: string; taskKey?: string; taskKeyCost?: string; label?: string }>;
  denied?: ReadonlyArray<{ taskKey?: string }>;
  agentLabel?: string;
}): string | undefined {
  const cursor = input.timelineCursor;
  const tl = input.timeline;
  if (tl && cursor != null && cursor >= 0 && cursor < tl.length) {
    const entry = tl[cursor]!;
    if (typeof entry.taskKey === "string" && entry.taskKey.trim()) return entry.taskKey.trim();
    if (entry.kind === "agent") {
      const fromCost = typeof entry.taskKeyCost === "string" ? entry.taskKeyCost.trim() : "";
      if (fromCost) return fromCost;
    }
  }
  const denied = input.denied;
  if (denied?.length) {
    for (let i = denied.length - 1; i >= 0; i--) {
      const tk = denied[i]?.taskKey;
      if (typeof tk === "string" && tk.trim()) return tk.trim();
    }
  }
  return undefined;
}
