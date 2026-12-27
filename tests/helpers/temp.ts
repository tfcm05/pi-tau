/** 临时工作目录的 test 包装：跑完即删（prefix 仅用于辨识残留目录）。 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `test(name, withTempCwd(async (cwd) => { ... }))` 形态。 */
export function withTempCwd(
  fn: (cwd: string) => Promise<void>,
  prefix = "dwf-",
): () => Promise<void> {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), prefix));
    try {
      await fn(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

/** 临时目录的 realpath（/tmp 常是符号链接，路径比较要用真路径）。 */
export function tmpDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}
