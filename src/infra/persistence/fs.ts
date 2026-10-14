/**
 * 基于 JSON 持久化的共享文件系统原语。
 *
 * persistence/run.ts（工作流运行）与 persistence/saved.ts（已保存的工作流命令）
 * 都把纯 JSON 记录持久化到项目/用户目录，每条记录一个文件，且都需要
 * 同样的三项保证：
 *
 *  1. 带恢复备份的原子写入——写入中途崩溃绝不能破坏活动文件，之后发现的
 *     主文件截断仍可从最后一次良好写入中恢复。
 *  2. 读取时的损坏恢复——主文件截断/损坏时回退到 `.bak` 伴生文件，而非
 *     丢失记录。
 *  3. 缺失或不可读的目录降级为“无文件”而非抛错——列目录绝不因某存储位置
 *     暂时不可访问（尚未创建、竞争中被删除、EACCES）而崩溃。
 *
 * 本模块是这三项保证的唯一实现，persistence/run.ts 与 persistence/saved.ts
 * 都调用它，而非各自维护并行副本。
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

/** JSON 持久化所用的文件系统操作。暴露供测试用。 */
export type PersistenceFsLayer = {
  /** Append one already-framed line to a side file, created 0o600 when missing. */
  appendFileSync: (path: string, data: string) => void;
  /** 硬链接（写互斥的 owner 文件原子认领）。 */
  linkSync: typeof linkSync;
  openSync: typeof openSync;
  readSync: typeof readSync;
  closeSync: typeof closeSync;
  truncateSync: typeof truncateSync;
  existsSync: typeof existsSync;
  mkdirSync: typeof mkdirSync;
  readdirSync: typeof readdirSync;
  readFileSync: typeof readFileSync;
  renameSync: typeof renameSync;
  statSync: typeof statSync;
  unlinkSync: typeof unlinkSync;
  writeFileSync: typeof writeFileSync;
};

/** 真实的 node:fs 实现。 */
export function defaultPersistenceFs(): PersistenceFsLayer {
  return {
    appendFileSync: (path, data) => appendFileSync(path, data, { mode: 0o600 }),
    linkSync,
    openSync,
    readSync,
    closeSync,
    truncateSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
  };
}

/** 在真实 node:fs 之上合并部分覆盖（测试用）。 */
export function resolvePersistenceFs(overrides?: Partial<PersistenceFsLayer>): PersistenceFsLayer {
  const base = defaultPersistenceFs();
  return overrides ? { ...base, ...overrides } : base;
}

/** 确保 `dir` 存在（递归 mkdir），幂等。 */
export function ensureDir(fs: PersistenceFsLayer, dir: string): void {
  // 0o700：工作流运行文件含脚本与 agent 结果，同机其他用户不应列目录。
  // umask 只能屏蔽位，不会把 0o700 变大，无需额外 chmod；已存在的旧目录
  // （早期以默认权限建立）保持原样，本函数幂等不去改已建目录。
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * 原子地把 JSON 写入 `path`：先写临时文件再 rename（同一文件系统上原子，
 * 崩溃不会损坏活动文件），随后尽力以刚写入的良好状态刷新 `.bak`
 * 伴生文件——readJsonWithBackupRecovery() 发现主文件截断时（例如在
 * rename 并不完全原子的文件系统/操作系统组合上被断电打断）用它恢复。
 */
export function writeJsonAtomicWithBackup(fs: PersistenceFsLayer, path: string, data: unknown): void {
  // 崩溃镜像语义：`.bak` 装的是**刚写入的这一版**（与「保留上一版」的
  // writeJsonAtomicPreservingPreviousBackup 相对），主文件截断时读回的仍是最后良好状态。
  writeJsonAtomic(fs, path, data, false, JSON.stringify(data, null, 2));
}

/**
 * 与 writeJsonAtomicWithBackup 相同的 tmp 写入 + 原子 rename 协议，但备份写失败会直接抛错。
 * 仅在必须保留源记录直到替换完成（变更须完全可恢复，尤其已保存工作流重命名）时使用此严格变体。
 */
export function writeJsonAtomicWithBackupStrict(fs: PersistenceFsLayer, path: string, data: unknown): void {
  writeJsonAtomic(fs, path, data, true);
}

/**
 * 把文件的**上一版**内容保留为 `.bak` 的原子写入（**版本历史**语义，而非崩溃镜像
 * 语义）：一次意外的同名覆盖让旧版仍可找回，而不是把它连同可被恢复的字节一起
 * 抹掉。随后 `readJsonWithBackupRecovery()` 在主文件不可读时取回的正是上一版，
 * 严格优于「不可恢复地丢失」。
 *
 * 上一版只在**读得出且能解析**时才被采用：损坏的主文件不得污染备份（否则下一次
 * 损坏就什么都丢了），而读不出主文件也不得让保存失败（tmp+rename 本身不需要读
 * 权限）——这两种情况下，只要现有 `.bak` 仍能解析就保留它，否则以新内容做镜像。
 */
export function writeJsonAtomicPreservingPreviousBackup(
  fs: PersistenceFsLayer,
  path: string,
  data: unknown,
): void {
  let previous: string | undefined;
  try {
    if (fs.existsSync(path)) {
      const raw = fs.readFileSync(path, "utf8");
      JSON.parse(raw); // 校验——损坏的字节不是可恢复的版本
      previous = raw;
    }
  } catch {
    previous = undefined; // 保留现有 .bak，而不是把垃圾复制进去
  }
  const json = JSON.stringify(data, null, 2);
  writeJsonAtomicPreserving(fs, path, json, previous ?? json);
}

/**
 * 与 writeJsonAtomicWithBackup 同样的 tmp+rename 协议，但 `.bak` 装的是**上一版**。
 *
 * 取捨（上一版不可解析时）：只要现有 `.bak` 仍能解析就原样保留——它比「不确定的
 * 新内容镜像」更可能是有价值的旧版；它自己也损坏了才以新内容做镜像，因为损坏的
 * `.bak` 不是恢复源，而新内容严格优于它。
 */
function writeJsonAtomicPreserving(
  fs: PersistenceFsLayer,
  path: string,
  json: string,
  preferredBackup: string,
): void {
  const reusableBackup = (): boolean => {
    try {
      JSON.parse(fs.readFileSync(`${path}.bak`, "utf8"));
      return true;
    } catch {
      return false;
    }
  };
  // 上一版就是新内容（说明上一版不可解析）时，尽力保留最后一份好的备份：
  // 传 undefined 让公共协议退回「不写 .bak」。
  const backup =
    preferredBackup === json && fs.existsSync(`${path}.bak`) && reusableBackup() ? undefined : preferredBackup;
  writeJsonAtomic(fs, path, JSON.parse(json), false, backup);
}

function writeJsonAtomic(
  fs: PersistenceFsLayer,
  path: string,
  data: unknown,
  strictBackup: boolean,
  backupJson?: string,
): void {
  const json = JSON.stringify(data, null, 2);
  // 独占创建（`wx`）防符号链接跟随：若 `.tmp` 已被预置为指向其他位置的
  // symlink，open 会因 EEXIST 失败而不是解引用写入攻击者指定的文件；
  // mode 0o600 限定仅当前用户可读写。
  try {
    fs.writeFileSync(`${path}.tmp`, json, { flag: "wx", mode: 0o600 });
  } catch (err) {
    // 陈旧的 .tmp 残留（正常崩溃后）——删除后重试一次；仍失败则上抛。
    try {
      fs.unlinkSync(`${path}.tmp`);
    } catch {
      // 删除失败也继续尝试写入，让后续错误原样上抛
    }
    fs.writeFileSync(`${path}.tmp`, json, { flag: "wx", mode: 0o600 });
  }
  fs.renameSync(`${path}.tmp`, path);
  // 未指定备份内容 → **不碰** .bak：保留现有那一份（保留上一版语义）。
  if (backupJson === undefined) return;
  const backup = backupJson;
  if (strictBackup) {
    fs.writeFileSync(`${path}.bak`, backup, { mode: 0o600 });
    return;
  }
  try {
    fs.writeFileSync(`${path}.bak`, backup, { mode: 0o600 });
  } catch {
    // 备份失败可忽略，主文件已写完。
  }
}

/** 从 `path` 读取 JSON，主文件缺失或无法解析时回退 `path.bak`，两者皆败则返回 null。 */
export function readJsonWithBackupRecovery<T>(fs: PersistenceFsLayer, path: string): T | null {
  for (const candidate of [path, `${path}.bak`]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return JSON.parse(fs.readFileSync(candidate, "utf-8")) as T;
    } catch {
      // 该文件损坏则试下一个。
    }
  }
  return null;
}

/**
 * 列出 `dir` 中的 `.json` 记录文件。缺失目录（尚未创建）或不可读目录
 * （existsSync 检查与 readdirSync 之间被删除、权限拒绝等）都降级为
 * 空列表而非抛错——调用方（运行列表、已保存工作流列表）绝不能让
 * 导航器/列表因某个存储位置暂时不可访问而崩溃。
 */
export function listJsonFilesSafe(fs: PersistenceFsLayer, dir: string): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
}

/** 尽力 unlink，忽略缺失文件/权限错误，返回是否删除了内容。 */
export function unlinkIfExistsSafe(fs: PersistenceFsLayer, path: string): boolean {
  try {
    if (fs.existsSync(path)) {
      fs.unlinkSync(path);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}
