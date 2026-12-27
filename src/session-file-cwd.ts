import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

/**
 * 只读探测会话头部（仅第一行）的大小上限。与 pi 自身约 1 MiB 的会话
 * 扫描无关——只需头部，故将读取量压得很小。
 */
const SESSION_HEADER_SCAN_BYTES = 64 * 1024;

/**
 * 只读探测会话 JSONL 文件头部行中的项目 cwd。
 * 不调用 SessionManager.open()——该 API 会创建目录、可能改写空文件/旧文件，
 * 并加载完整历史。用于 session_shutdown 时的 resume/fork 目标检查。
 * 不可读 / 过大 / 非会话文件返回 undefined；调用方按关闭原因决定是
 * 保守关闭还是放行。
 */
export function sessionFileCwd(sessionFile: string | undefined): string | undefined {
  if (!sessionFile || !existsSync(sessionFile)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(sessionFile, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(4096);
    const chunks: string[] = [];
    let scanned = 0;
    while (scanned < SESSION_HEADER_SCAN_BYTES) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, SESSION_HEADER_SCAN_BYTES - scanned), null);
      if (n === 0) {
        chunks.push(decoder.end());
        break;
      }
      scanned += n;
      const chunk = decoder.write(buffer.subarray(0, n));
      const nl = chunk.indexOf("\n");
      if (nl !== -1) {
        chunks.push(chunk.slice(0, nl));
        break;
      }
      chunks.push(chunk);
    }
    const line = chunks.join("").trim();
    if (!line) return undefined;
    const entry = JSON.parse(line) as { type?: string; cwd?: unknown };
    if (entry.type !== "session" || typeof entry.cwd !== "string" || !entry.cwd) return undefined;
    return resolve(entry.cwd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略探测文件描述符上的关闭错误
      }
    }
  }
}
