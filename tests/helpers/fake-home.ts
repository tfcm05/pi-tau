import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

const HOME_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PI_CODING_AGENT_DIR",
] as const;
type HomeEnvKey = (typeof HOME_ENV_KEYS)[number];

/**
 * Temporarily point Node's os.homedir() at a fake home directory.
 *
 * On Windows, os.homedir() prefers USERPROFILE over HOME. Tests that only set
 * HOME can still write into the real user profile, so set both and restore the
 * complete Windows home env tuple afterwards.
 *
 * `PI_CODING_AGENT_DIR` 同样要清掉：`workflowHomeDir()` 只要它非空就改用它当用户级根
 * （见 `src/workflow/infra/persistence/layout.ts` 的 `workflowHomeDir()`），残留时会压过假 HOME，让所有用例共用同一个
 * 真实的用户级 saved/设置目录——跨用例污染，而且会写到磁盘上。
 */
export function withFakeHome<T>(home: string, fn: () => T): T {
  const restore = installFakeHome(home);
  try {
    return fn();
  } finally {
    restore();
  }
}

/** Async variant of withFakeHome(). */
export async function withFakeHomeAsync<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const restore = installFakeHome(home);
  try {
    return await fn();
  } finally {
    restore();
  }
}

function installFakeHome(home: string): () => void {
  const original = new Map<HomeEnvKey, string | undefined>();
  for (const key of HOME_ENV_KEYS) original.set(key, process.env[key]);

  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.PI_CODING_AGENT_DIR;

  if (process.platform === "win32") {
    const parsed = parse(home);
    const drive = parsed.root.replace(/[\\/]$/, "");
    if (drive) {
      process.env.HOMEDRIVE = drive;
      const homePath = home.slice(drive.length);
      process.env.HOMEPATH = homePath || "\\";
    }
  }

  return () => {
    for (const key of HOME_ENV_KEYS) {
      const value = original.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

/** cwd + 隔离 HOME 的 test 包装：`test(name, withIsolatedHome(async (cwd) => {...}))`。 */
export function withIsolatedHome(
  fn: (cwd: string) => Promise<void>,
  prefix = "pi-dw-",
): () => Promise<void> {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), `${prefix}cwd-`));
    const fakeHome = mkdtempSync(join(tmpdir(), `${prefix}home-`));
    try {
      await withFakeHomeAsync(fakeHome, () => fn(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  };
}
