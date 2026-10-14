/**
 * 保存与加载可复用的工作流命令。
 */

import { createHash } from "node:crypto";
import { sanitizeRenderText } from "../runtime/sanitize.js";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ensureDir as ensureDirFs,
  listJsonFilesSafe,
  type PersistenceFsLayer,
  readJsonWithBackupRecovery,
  resolvePersistenceFs,
  writeJsonAtomicPreservingPreviousBackup,
  writeJsonAtomicWithBackupStrict,
} from "./fs.js";
import { workflowProjectPaths, workflowUserSavedDir } from "./paths.js";

/** 行来自哪个持久化层。本地为两档（project > user）。 */
export type SavedWorkflowSource = "project" | "user";

export interface SavedWorkflow {
  /** 命令名（不带扩展名的文件名）。 */
  name: string;
  /** 用户可读的描述。 */
  description: string;
  /** 工作流脚本。若记录用同目录 `scriptPath` 而非内联脚本，加载时从该路径填充。 */
  script: string;
  /** 参数化工作流的可选参数 schema。 */
  parameters?: Record<string, { type: string; description?: string; required?: boolean; default?: unknown }>;
  /** 显示位置，为兼容现有调用方保留。 */
  location: "project" | "user";
  /** 提供本行的精确持久化层。 */
  source: SavedWorkflowSource;
  /** 完整文件路径，是行的身份标识而非展示元数据。 */
  path: string;
  /** 保存时间。 */
  savedAt: string;
}

export type SavedWorkflowMutationResult =
  | { ok: true; workflow?: SavedWorkflow }
  | {
      ok: false;
      code: "missing" | "stale" | "conflict" | "invalid" | "io-error";
      message: string;
    };

/** 稳定的内容指纹，用于防护同路径竞争下的变更。 */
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
  /** 保存一个工作流。新保存默认写入当前项目层。 */
  save(
    workflow: Omit<SavedWorkflow, "path" | "savedAt" | "source" | "location">,
    location?: SavedWorkflowSource,
  ): SavedWorkflow;
  /** 按 project > user 优先级加载工作流。 */
  load(name: string): SavedWorkflow | null;
  /** 列出可见工作流，每个命令名只显示最高优先级一行。 */
  list(): SavedWorkflow[];
  /** 精确删除可见行所代表的源。 */
  delete(workflow: SavedWorkflow | string, location?: "project" | "user"): SavedWorkflowMutationResult | boolean;
  /** 精确重命名可见行所代表的源。 */
  rename(workflow: SavedWorkflow, name: string): SavedWorkflowMutationResult;
}

/**
 * 已保存工作流名既是 Pi 斜杠命令名也是文件名。校验集中在一处，使 /workflows
 * save、rename 与命令注册共享同一可达边界。空白、控制字符、Unicode 格式字符
 * （含 bidi 控制符）与路径分隔符永远构不成安全的命令/文件身份。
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
    throw new Error(
      "已保存的 workflow 名称必须是非空、路径安全的名称，可作为斜杠命令使用，且不含空白、控制字符或路径。",
    );
  }
}

/**
 * 相对已保存 workflow 自身目录解析 `scriptPath`。空值、绝对路径、含 NUL、或逃出该目录时返回 null。
 */
export function resolveSavedScriptPath(savedDir: string, scriptPath: string): string | null {
  if (typeof scriptPath !== "string") return null;
  if (scriptPath.length === 0 || scriptPath.trim().length === 0 || scriptPath.includes("\0")) return null;
  if (isAbsolute(scriptPath)) return null;
  const asPosix = scriptPath.replace(/\\/g, "/");
  if (asPosix.startsWith("/") || /^[a-zA-Z]:/.test(asPosix)) return null;
  const resolved = resolve(savedDir, scriptPath);
  const rel = relative(resolve(savedDir), resolved);
  if (rel === "") return null;
  if (isAbsolute(rel)) return null;
  if (rel === ".." || rel.startsWith(`..${sep}`)) return null;
  return resolved;
}

export function createWorkflowStorage(cwd: string, fsOverride?: Partial<PersistenceFsLayer>): WorkflowStorage {
  const fs = resolvePersistenceFs(fsOverride);
  const paths = workflowProjectPaths(cwd);
  const dirs: Record<SavedWorkflowSource, string> = {
    project: paths.savedDir,
    user: workflowUserSavedDir(),
  };

  const ensureDir = (dir: string) => ensureDirFs(fs, dir);
  const locationFor = (source: SavedWorkflowSource): "project" | "user" => (source === "user" ? "user" : "project");
  const sourcePath = (name: string, source: SavedWorkflowSource): string => {
    assertSafeSavedWorkflowName(name);
    return join(dirs[source], `${name}.json`);
  };
  const sourceFor = (workflow: SavedWorkflow): SavedWorkflowSource => {
    // 防御性兼容：旧调用方提供的记录可能没有 source。真实行总是携带
    // source，且下方仍会按精确路径校验。
    if (workflow.source === "project" || workflow.source === "user") return workflow.source;
    return workflow.location === "user" ? "user" : "project";
  };

  // 与 persistence/run.ts 相同的原子写入带备份 + 损坏恢复约定
  // （见 persistence/fs.ts）——已保存的工作流是用户创作产物，同样值得
  // 像运行的可恢复状态一样防御写入中途崩溃或文件截断。
  const loadFromFile = (path: string, source: SavedWorkflowSource): SavedWorkflow | null => {
    const data = readJsonWithBackupRecovery<Record<string, unknown>>(fs, path);
    if (!data || typeof data !== "object" || !isSafeSavedWorkflowName((data as { name?: string }).name ?? ""))
      return null;
    const raw = data as Record<string, unknown>;
    const { scriptPath: rawScriptPath, ...rest } = raw;
    const record = rest as Omit<SavedWorkflow, "location" | "source" | "path">;
    if (typeof record.script !== "string" && typeof rawScriptPath === "string") {
      const sibling = resolveSavedScriptPath(dirname(path), rawScriptPath);
      if (sibling) {
        try {
          record.script = fs.readFileSync(sibling, "utf8");
        } catch {
          return null;
        }
      }
    }
    if (typeof record.script !== "string") return null;
    // 回读注入：文件是低信任输入，name 已由 isSafeSavedWorkflowName
    // 拒绝控制字符；description 等展示字段统一净化，防终端控制序列经 UI 注入。
    if (typeof record.description === "string") record.description = sanitizeRenderText(record.description);
    return {
      ...record,
      location: locationFor(source),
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
    const source = sourceFor(workflow);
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
        message: "已保存 workflow 源码已变更，请刷新导航器后重试。",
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
      return { ok: false, code: "stale", message: "已保存 workflow 已变更，请刷新导航器后重试。" };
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
    // 清理重试，使失败的事务不会留下阻挡下次尝试的目标。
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
    save(workflow, location = "project") {
      assertSafeSavedWorkflowName(workflow.name);
      const source: SavedWorkflowSource = location === "user" ? "user" : "project";
      ensureDir(dirs[source]);
      const path = sourcePath(workflow.name, source);
      const saved: SavedWorkflow = {
        ...workflow,
        // location 始终由持久层推导，与读取路径同源，不是调用方可左右的事实。
        location: locationFor(source),
        source,
        path,
        savedAt: new Date().toISOString(),
      };
      // 覆盖安全（保留上一版）：一次意外的同名保存不得毁掉旧脚本。
      writeJsonAtomicPreservingPreviousBackup(fs, path, saved);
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
        // 让一个糟糕的存储位置拖垮整个列表。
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

    delete(workflow: SavedWorkflow | string, location?: "project" | "user"): SavedWorkflowMutationResult | boolean {
      if (typeof workflow === "string") {
        if (!isSafeSavedWorkflowName(workflow)) return false;
        const sources: SavedWorkflowSource[] =
          location === "user" ? ["user"] : location === "project" ? ["project"] : ["project", "user"];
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
          message:
            "已保存 workflow 的名称必须是非空、可作斜杠命令的安全名称，且不能含空白、控制字符或路径。",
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
          return { ok: false, code: "conflict", message: `已存在名为 /${name} 的已保存 workflow。` };
        }
      }
      const source = current.workflow.source;
      const targetPath = sourcePath(name, source);
      const renamed: SavedWorkflow = {
        ...current.workflow,
        name,
        source,
        location: locationFor(source),
        path: targetPath,
        savedAt: new Date().toISOString(),
      };
      let sourcePrimary: FileSnapshot;
      let sourceBackup: FileSnapshot;
      try {
        ensureDir(dirs[source]);
        sourcePrimary = snapshotFile(current.workflow.path);
        sourceBackup = snapshotFile(`${current.workflow.path}.bak`);
        // 替换必须先同时具备主文件与备份，之后才可触碰源。严格写入失败在
        // 返回前清理目标。
        writeJsonAtomicWithBackupStrict(fs, targetPath, renamed);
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