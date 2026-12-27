/**
 * 保存与加载可复用的工作流命令。
 *
 * 「已保存的工作流」是**发布产物**，不是目录里出现的 JSON 文件：保存动作（`workflow_control` 的 `save`）
 * 在写盘的同一次原子提交里写下发布标记，
 * 读回时只认新版标记与内联正文一致的记录。`load()`、`list()` 是全部
 * 解析面（`workflow` 工具的 `name`、嵌套 `workflow()` 等）的唯一入口，
 * 因此「手放的 JSON 不是命名工作流、不注册命令、不遮蔽内置」只在 `loadFromFile()` 一处实现。
 *
 * 这套判定是本扩展自己的来源模型，**不是文件系统认证**：能往 `saved/` 写文件的人同样能把标记抄进去。
 * 它挡的是「误放一个 JSON 就变更了命名空间」，不承诺对写权限持有者的真伪鉴别。
 */

import { createHash } from "node:crypto";
import { sanitizeRenderText } from "../runtime/sanitize.js";
import { basename, join } from "node:path";
import {
  ensureDir as ensureDirFs,
  listJsonFilesSafe,
  type PersistenceFsLayer,
  readJsonWithBackupRecovery,
  resolvePersistenceFs,
  writeJsonAtomicPreservingPreviousBackup,
  writeJsonAtomicWithBackupStrict,
} from "./fs.js";
import { workflowProjectPaths, workflowUserSavedDir } from "./layout.js";

/** 行来自哪个持久化层。本地为两档（project > user）。 */
export type SavedWorkflowSource = "project" | "user";

export interface SavedWorkflow {
  /** 命令名（不带扩展名的文件名）。 */
  name: string;
  /** 供用户阅读的描述。 */
  description: string;
  /** 与发布标记一起提交的内联工作流脚本。 */
  script: string;
  /** 参数化工作流的可选参数 schema。 */
  parameters?: Record<string, { type: string; description?: string; required?: boolean; default?: unknown }>;
  /** 提供本行的精确持久化层。 */
  source: SavedWorkflowSource;
  /** 完整文件路径，是行的身份标识而非展示元数据。 */
  path: string;
  /** 保存时间。 */
  savedAt: string;
}

/** 取可执行的脚本正文。 */
export function requireHostRunnableSavedScript(wf: Pick<SavedWorkflow, "name" | "script">): string {
  return wf.script;
}

/**
 * 发布标记的格式标识。只有保存动作写入它；读回时不认识的格式一律按未发布处理（fail-closed）。
 */
export const SAVED_WORKFLOW_PUBLICATION_FORMAT = "pi-workflow-saved/1";

/** 发布来源：只有显式保存（`workflow_control` 的 `save`）。 */
export type SavedWorkflowPublicationKind = "save";

/** 与记录正文同一次原子写入的发布标记（只存在于盘上，不是 `SavedWorkflow` 的展示字段）。 */
export interface SavedWorkflowPublicationRecord {
  format: string;
  kind: SavedWorkflowPublicationKind;
  /** 与记录 `savedAt` 相同：标记与正文必须属于同一次提交。 */
  at: string;
  /** 覆盖正文关键字段的 sha256；任何发布后改写都会让它对不上。 */
  digest: string;
}

/** 记录正文里参与发布判定的字段（未知字段不参与，也不会被展示）。 */
interface CommittedSavedRecord {
  name: string;
  description: unknown;
  script: unknown;
  parameters: unknown;
  savedAt: unknown;
}

/** 写盘与读回共用的 digest 输入：字段顺序固定，避免 JSON 键序影响判定。 */
function publicationDigest(committed: CommittedSavedRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        committed.name,
        committed.description ?? null,
        committed.script ?? null,
        committed.parameters ?? null,
        committed.savedAt ?? null,
      ]),
    )
    .digest("hex");
}

/** 组装要随正文一起落盘的发布标记。 */
function publicationRecord(
  workflow: Pick<SavedWorkflow, "name" | "description" | "script" | "parameters" | "savedAt">,
): SavedWorkflowPublicationRecord {
  return {
    format: SAVED_WORKFLOW_PUBLICATION_FORMAT,
    kind: "save",
    at: workflow.savedAt,
    digest: publicationDigest({
      name: workflow.name,
      description: workflow.description,
      script: workflow.script,
      parameters: workflow.parameters,
      savedAt: workflow.savedAt,
    }),
  };
}

function hasValidPublication(marker: unknown, committed: CommittedSavedRecord): boolean {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
  const record = marker as Record<string, unknown>;
  return record.format === SAVED_WORKFLOW_PUBLICATION_FORMAT &&
    record.kind === "save" &&
    typeof record.at === "string" && record.at === committed.savedAt &&
    typeof record.digest === "string" && record.digest === publicationDigest(committed);
}

/** 文件名即命令名；记录自称的名字必须与它所在的文件一致。 */
function recordNameOf(path: string): string {
  const file = basename(path);
  return file.endsWith(".json") ? file.slice(0, -"json".length - 1) : file;
}

export type SavedWorkflowMutationResult =
  | { ok: true; workflow?: SavedWorkflow }
  | {
      ok: false;
      code: "missing" | "stale" | "conflict" | "invalid" | "io-error";
      message: string;
    };

/** 稳定的内容指纹，用于识别同一路径上的并发变更。 */
export function savedWorkflowRevision(
  workflow: Pick<SavedWorkflow, "name" | "description" | "script" | "parameters" | "savedAt">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        name: workflow.name,
        description: workflow.description,
        script: workflow.script,
        parameters: workflow.parameters ?? null,
        savedAt: workflow.savedAt,
      }),
    )
    .digest("hex");
}

export interface WorkflowStorage {
  /** 保存一个工作流。新的保存默认写入当前项目层。 */
  save(
    workflow: Omit<SavedWorkflow, "path" | "savedAt" | "source">,
    source?: SavedWorkflowSource,
  ): SavedWorkflow;
  /** 按 project 优先于 user 的顺序加载工作流。 */
  load(name: string): SavedWorkflow | null;
  /** 列出可见的工作流，每个命令名只保留优先级最高的一条。 */
  list(): SavedWorkflow[];
  /** 精确删除可见行所代表的源。 */
  delete(workflow: SavedWorkflow | string, source?: SavedWorkflowSource): SavedWorkflowMutationResult | boolean;
  /** 精确重命名可见行所代表的源。 */
  rename(workflow: SavedWorkflow, name: string): SavedWorkflowMutationResult;
}

/** 名称规则的唯一措辞：save 抛错与 rename 返回都用这一句。 */
export const SAVED_WORKFLOW_NAME_RULE =
  "已保存 workflow 的名称必须是非空、可作斜杠命令的安全名称，且不能含空白、控制字符或路径。";

/**
 * 已保存工作流的名称既是 Pi 的斜杠命令名，也是文件名。校验集中在一处，使 /workflows
 * save、rename 与命令注册共享同一可达边界。含空白、控制字符、Unicode 格式字符（含 bidi
 * 控制符）或路径分隔符的名称，都不构成安全的命令名或文件名。
 */
export function isSafeSavedWorkflowName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    name.trim() === name &&
    !/[\s/\\\0]/u.test(name) &&
    !/[\p{Cc}\p{Cf}]/u.test(name) &&
    name !== "." &&
    name !== ".."
  );
}

export function assertSafeSavedWorkflowName(name: string): void {
  if (!isSafeSavedWorkflowName(name)) {
    throw new Error(SAVED_WORKFLOW_NAME_RULE);
  }
}

export function createWorkflowStorage(cwd: string, fsOverride?: Partial<PersistenceFsLayer>): WorkflowStorage {
  const fs = resolvePersistenceFs(fsOverride);
  const paths = workflowProjectPaths(cwd);
  const dirs: Record<SavedWorkflowSource, string> = {
    project: paths.savedDir,
    user: workflowUserSavedDir(),
  };

  const ensureDir = (dir: string) => ensureDirFs(fs, dir);
  const sourcePath = (name: string, source: SavedWorkflowSource): string => {
    assertSafeSavedWorkflowName(name);
    return join(dirs[source], `${name}.json`);
  };

  // 沿用 persistence/run.ts 的原子写入、备份与损坏恢复约定（见 persistence/fs.ts）：已保存
  // 的工作流是用户创作产物，与运行的可恢复状态一样需要防御写入中途崩溃或文件截断。
  //
  // 本函数是「什么算命名工作流」的唯一判定点：未发布记录在此返回 null，于是 load()/list()
  // 及所有建在它们之上的解析面（工具 name、嵌套 workflow()）都看不到它。
  const loadFromFile = (path: string, source: SavedWorkflowSource): SavedWorkflow | null => {
    const data = readJsonWithBackupRecovery<Record<string, unknown>>(fs, path);
    if (!data || typeof data !== "object" || !isSafeSavedWorkflowName((data as { name?: string }).name ?? ""))
      return null;
    const raw = data as Record<string, unknown>;
    // 名字必须与文件名一致：手放的 `x.json` 自称 y 会让「按名删除/改名」碰到另一个文件。
    if (raw.name !== recordNameOf(path)) return null;
    const { publication, ...rest } = raw;
    if (typeof rest.script !== "string") return null;
    const record = rest as Omit<SavedWorkflow, "source" | "path">;
    if (!hasValidPublication(publication, {
      name: raw.name,
      description: raw.description,
      script: rest.script,
      parameters: raw.parameters,
      savedAt: raw.savedAt,
    })) return null;
    // 回读时按低信任输入处理：name 已由 isSafeSavedWorkflowName 拒绝控制字符，description
    // 等展示字段统一净化，避免终端控制序列经 UI 注入。
    if (typeof record.description === "string") record.description = sanitizeRenderText(record.description);
    return {
      ...record,
      source,
      path,
    };
  };
  const hasRecord = (path: string): boolean => {
    try {
      return fs.existsSync(path) || fs.existsSync(`${path}.bak`);
    } catch {
      return true; // 不可读即视为存在：不能覆盖无法验证的内容
    }
  };
  type ExactCurrentResult = Exclude<SavedWorkflowMutationResult, { ok: true }> | { ok: true; workflow: SavedWorkflow };
  const exactCurrent = (workflow: SavedWorkflow): ExactCurrentResult => {
    const source = workflow.source;
    let expected: string;
    try {
      expected = sourcePath(workflow.name, source);
    } catch (error) {
      return { ok: false, code: "invalid", message: error instanceof Error ? error.message : String(error) };
    }
    if (workflow.path !== expected) {
      return {
        ok: false,
        code: "stale",
        message: "已保存 workflow 源码已变更，请重新读取后重试。",
      };
    }
    const current = loadFromFile(expected, source);
    if (!current) {
      return hasRecord(expected)
        ? { ok: false, code: "stale", message: "已保存 workflow 源码不可读或已失效。" }
        : { ok: false, code: "missing", message: "该已保存 workflow 已不存在。" };
    }
    if (
      current.source !== source ||
      current.name !== workflow.name ||
      savedWorkflowRevision(current) !== savedWorkflowRevision(workflow)
    ) {
      return { ok: false, code: "stale", message: "已保存 workflow 已变更，请重新读取后重试。" };
    }
    return { ok: true, workflow: current };
  };
  type FileSnapshot = { path: string; existed: boolean; contents?: string };
  const snapshotFile = (path: string): FileSnapshot => {
    const existed = fs.existsSync(path);
    return existed ? { path, existed, contents: fs.readFileSync(path, "utf-8") } : { path, existed };
  };
  const restoreFile = (snapshot: FileSnapshot): void => {
    if (snapshot.existed) fs.writeFileSync(snapshot.path, snapshot.contents ?? "");
    else if (fs.existsSync(snapshot.path)) fs.unlinkSync(snapshot.path);
  };
  const cleanupTarget = (path: string): void => {
    // 清理重试，使失败的事务不会留下阻碍下次尝试的目标。
    for (const candidate of [`${path}.tmp`, path, `${path}.bak`]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!fs.existsSync(candidate)) break;
          fs.unlinkSync(candidate);
          break;
        } catch {
          if (attempt === 1) break;
        }
      }
    }
  };
  const removeSource = (path: string): SavedWorkflowMutationResult => {
    let primary: FileSnapshot;
    let backup: FileSnapshot;
    try {
      primary = snapshotFile(path);
      backup = snapshotFile(`${path}.bak`);
    } catch (error) {
      return { ok: false, code: "io-error", message: error instanceof Error ? error.message : String(error) };
    }
    if (!primary.existed && !backup.existed)
      return { ok: false, code: "missing", message: "该已保存 workflow 已不存在。" };
    try {
      // 先移除恢复伴生文件。若主文件删除失败，恢复伴生文件，使删除或后续
      // 恢复读取都不会观察到半状态。
      if (backup.existed) fs.unlinkSync(backup.path);
      if (primary.existed) fs.unlinkSync(primary.path);
      return { ok: true };
    } catch (error) {
      try {
        restoreFile(primary);
        restoreFile(backup);
      } catch {
        // 保留原始 I/O 错误；故障瞬时时源已被恢复，无论如何重试都是安全的。
      }
      return { ok: false, code: "io-error", message: error instanceof Error ? error.message : String(error) };
    }
  };

  return {
    save(workflow, source = "project") {
      assertSafeSavedWorkflowName(workflow.name);
      ensureDir(dirs[source]);
      const path = sourcePath(workflow.name, source);
      const saved: SavedWorkflow = {
        ...workflow,
        source,
        path,
        savedAt: new Date().toISOString(),
      };
      // 发布标记与正文在同一次原子写入里落地：读回时它既是「这是保存动作写的」的唯一凭证，
      // 也是这段正文的封条——发布后手改字段会让 digest 对不上，记录就不再是命名工作流。
      // 覆盖安全（保留上一版）：一次意外的同名保存不得毁掉旧脚本。
      writeJsonAtomicPreservingPreviousBackup(fs, path, { ...saved, publication: publicationRecord(saved) });
      return saved;
    },

    load(name: string): SavedWorkflow | null {
      if (!isSafeSavedWorkflowName(name)) return null;
      // project 优先于 user
      return loadFromFile(sourcePath(name, "project"), "project") ?? loadFromFile(sourcePath(name, "user"), "user");
    },

    list(): SavedWorkflow[] {
      const workflows: SavedWorkflow[] = [];
      const seen = new Set<string>();
      const addDir = (source: SavedWorkflowSource) => {
        // 缺失或不可读的目录（尚未创建、竞争中被删除、权限拒绝）在此降级为
        // “没有文件”——与 persistence/run.ts 的 list() 同一守卫——而非抛错，
        // 让一个损坏的存储位置导致整个列表不可用。
        for (const file of listJsonFilesSafe(fs, dirs[source])) {
          const workflow = loadFromFile(join(dirs[source], file), source);
          if (workflow && !seen.has(workflow.name)) {
            seen.add(workflow.name);
            workflows.push(workflow);
          }
        }
      };
      // 优先级顺序镜像 load()：project > user。
      addDir("project");
      addDir("user");
      return workflows.sort((a, b) => a.name.localeCompare(b.name));
    },

    delete(workflow: SavedWorkflow | string, source?: SavedWorkflowSource): SavedWorkflowMutationResult | boolean {
      if (typeof workflow === "string") {
        if (!isSafeSavedWorkflowName(workflow)) return false;
        const sources: SavedWorkflowSource[] =
          source === "user" ? ["user"] : source === "project" ? ["project"] : ["project", "user"];
        let deleted = false;
        for (const source of sources) {
          const current = loadFromFile(sourcePath(workflow, source), source);
          if (!current) continue;
          const result = removeSource(current.path);
          if (!result.ok) return false;
          deleted = true;
        }
        return deleted;
      }
      const current = exactCurrent(workflow);
      if (!current.ok) return current;
      return removeSource(current.workflow.path);
    },

    rename(workflow, name): SavedWorkflowMutationResult {
      if (!isSafeSavedWorkflowName(name)) {
        return {
          ok: false,
          code: "invalid",
          message: SAVED_WORKFLOW_NAME_RULE,
        };
      }
      const current = exactCurrent(workflow);
      if (!current.ok) return current;
      if (name === current.workflow.name) return { ok: true, workflow: current.workflow };

      // 命令名按优先级全局解析：目标名在任何层被占用都算歧义，即使当前行
      // 被另一层遮蔽。写入前拒绝，而不是按名变异一个回退行。
      for (const source of ["project", "user"] as const) {
        const target = sourcePath(name, source);
        if (hasRecord(target)) {
          return { ok: false, code: "conflict", message: `/${name} 已被占用：已存在同名的已保存 workflow。` };
        }
      }
      const source = current.workflow.source;
      const targetPath = sourcePath(name, source);
      const renamed: SavedWorkflow = {
        ...current.workflow,
        name,
        source,
        path: targetPath,
        savedAt: new Date().toISOString(),
      };
      let sourcePrimary: FileSnapshot;
      let sourceBackup: FileSnapshot;
      try {
        ensureDir(dirs[source]);
        sourcePrimary = snapshotFile(current.workflow.path);
        sourceBackup = snapshotFile(`${current.workflow.path}.bak`);
        // 改名也是发布动作：显式保存之后的名字变化同样要留下与正文一致的标记，
        // 否则改名后的行会因 digest 失效而不再是命名工作流。
        // 替换必须先同时具备主文件与备份，之后才可改动源文件。严格写入失败在
        // 返回前清理目标。
        writeJsonAtomicWithBackupStrict(fs, targetPath, { ...renamed, publication: publicationRecord(renamed) });
      } catch (error) {
        cleanupTarget(targetPath);
        return { ok: false, code: "io-error", message: error instanceof Error ? error.message : String(error) };
      }
      const removed = removeSource(current.workflow.path);
      if (!removed.ok) {
        cleanupTarget(targetPath);
        try {
          restoreFile(sourcePrimary);
          restoreFile(sourceBackup);
        } catch {
          // 故障瞬时时原始字节被恢复；清理使下次重试确定。
        }
        return removed;
      }
      return { ok: true, workflow: renamed };
    },
  };
}