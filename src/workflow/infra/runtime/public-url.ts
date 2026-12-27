/**
 * 公网 URL / 地址判定。研究 web 工具（DNS + 抓取）与规划 bash（同步字面量）共用。
 *
 * - `isPrivateIp` / `looksLikePublicHttpUrl`：同步，只看字面量，不做 DNS。
 * - `assertPublicHttpUrl`：异步，解析 A/AAAA，任一私网即拒。
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true; // 畸形当私网处理
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // 127/8 环回
  if (a === 169 && b === 254) return true; // 169.254/16 链路本地（云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 基准测试
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true; // 环回 / 未指定
  // fe80::/10 链路本地（fe80–febf）
  if (/^fe[89ab]/.test(lower)) return true;
  // fc00::/7 ULA（fc00–fdff）
  if (/^f[cd]/.test(lower)) return true;
  return false;
}

function mappedIpv4(ip: string): string | null {
  const rest = ip.replace(/^::ffff:/i, "");
  if (rest === ip) return null; // 无 ::ffff: 前缀
  if (!/^[0-9a-f.:]+$/i.test(rest)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) return rest;
  const parts = rest.split(":");
  if (parts.length !== 2) return null;
  const bytes: number[] = [];
  for (const p of parts) {
    const v = parseInt(p, 16);
    if (!Number.isFinite(v) || v > 0xffff) return null;
    bytes.push((v >> 8) & 0xff, v & 0xff);
  }
  return bytes.join(".");
}

/** 私网 / 环回 / 链路本地 / CGNAT / ULA；无法识别的地址一律当私网（宁紧勿松）。 */
export function isPrivateIp(ip: string): boolean {
  const mapped = mappedIpv4(ip);
  if (mapped) return isPrivateIpv4(mapped);
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true;
}

/**
 * 同步公网 http(s) 粗检：供规划 bash 白名单使用（不能做 DNS）。
 * 拒绝非 http(s)、localhost、字面量私网 IP；主机名不解析，由调用方知悉该缺口。
 */
export function looksLikePublicHttpUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (/^localhost$/i.test(host) || /\.localhost$/i.test(host)) return false;
  if (isIP(host) !== 0 && isPrivateIp(host)) return false;
  return true;
}

/**
 * SSRF 防护：仅允许 http/https；DNS 解析后检查全部 A/AAAA，任一私网即拒。
 */
export async function assertPublicHttpUrl(rawUrl: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`disallowed protocol: ${u.protocol} (only http/https)`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error(`missing hostname: ${rawUrl}`);
  if (/^localhost$/i.test(host) || /\.localhost$/i.test(host)) {
    throw new Error(`disallowed host: ${host}`);
  }
  let addresses: string[];
  try {
    addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  } catch {
    if (isIP(host) === 0) throw new Error(`cannot resolve host: ${host}`);
    addresses = [host];
  }
  if (addresses.length === 0) throw new Error(`cannot resolve host: ${host}`);
  for (const addr of addresses) {
    if (isPrivateIp(addr)) throw new Error(`non-public address: ${addr} (host ${host})`);
  }
}
