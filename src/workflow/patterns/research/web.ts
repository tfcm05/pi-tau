/**
 * 研究工作流使用的真实 web 工具。它们在扩展宿主进程（有网络访问）中执行，
 * 而非 subagent 沙箱，故经 Node 的 fetch 发起真实 HTTP 请求。
 *
 * - web_search: 尽力而为的 Bing HTML 抓取 -> 结果 {url, title}
 * - web_fetch:  抓取 URL 并返回可读文本（剥 HTML、截断）
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

/** 重定向手动跟随上限（3xx 跳数）。 */
const MAX_REDIRECTS = 5;
/** 响应体上限 2MB：content-length 预检 + 流式累积双重拦截。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** htmlToText 输入护栏：超过 10MB 先截断再做全量 regex。 */
const MAX_HTML_TO_TEXT_INPUT = 10 * 1024 * 1024;

function isPrivateIpv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8 私网
  if (a === 127) return true; // 127/8 环回
  if (a === 169 && b === 254) return true; // 169.254/16 链路本地（云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 私网
  if (a === 192 && b === 168) return true; // 192.168/16 私网
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true; // 环回 / 未指定
  // fe80::/10（fe80–febf 链路本地）
  if (/^fe[89ab]/.test(lower)) return true;
  return false;
}

function mappedIpv4(ip: string): string | null {
  // 仅处理 IPv4-mapped：::ffff:a.b.c.d 或 ::ffff:xxxx:xxxx（16 位组）
  const rest = ip.replace(/^::ffff:/i, "");
  if (!/^[0-9a-f.:]+$/i.test(rest)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) return rest; // 点分十进制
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

function isPrivateIp(ip: string): boolean {
  // IPv4-mapped IPv6（::ffff:8.8.8.8 / ::ffff:7f00:1 等）按 IPv4 判断
  const mapped = mappedIpv4(ip);
  if (mapped) return isPrivateIpv4(mapped);
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true; // 无法识别的地址一律拒绝（宁紧勿松）
}

/**
 * SSRF 防护：仅允许 http/https，拒绝环回/链路本地/私网地址。
 * 主机名经 DNS 解析后检查全部 A/AAAA 记录，任一私网地址即拒绝；
 * 解析失败且非字面 IP 也拒绝（宁紧勿松）。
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
  const host = u.hostname.replace(/^\[|\]$/g, ""); // Node URL 对 IPv6 保留方括号，剥掉
  if (!host) throw new Error(`missing hostname: ${rawUrl}`);
  if (/^localhost$/i.test(host) || /\.localhost$/i.test(host)) {
    throw new Error(`disallowed host: ${host}`);
  }
  let addresses: string[];
  try {
    addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  } catch {
    if (isIP(host) === 0) throw new Error(`cannot resolve host: ${host}`);
    addresses = [host]; // 字面 IP 解析失败时按字面判断
  }
  if (addresses.length === 0) throw new Error(`cannot resolve host: ${host}`);
  for (const addr of addresses) {
    if (isPrivateIp(addr)) throw new Error(`non-public address: ${addr} (host ${host})`);
  }
}

/** 流式读取响应体，累积超上限即中止。 */
async function readBodyLimited(res: Response, maxBytes: number): Promise<string> {
  const declared = res.headers.get("content-length");
  if (declared) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) {
      throw new Error(`response too large: content-length ${len} > ${maxBytes} bytes`);
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(`response exceeded ${maxBytes} bytes; aborted`);
      chunks.push(value);
    }
  } catch (err) {
    try {
      await reader.cancel(); // 中止底层下载
    } catch {
      /* ignore */
    }
    throw err;
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchText(url: string, timeoutMs = 15000): Promise<{ status: number; body: string }> {
  await assertPublicHttpUrl(url);
  let current = url;
  for (let hop = 0; ; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(current, {
        headers: { "user-agent": UA },
        signal: controller.signal,
        redirect: "manual", // 手动跟随，每跳重校验
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return { status: res.status, body: "" };
      if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (limit ${MAX_REDIRECTS})`);
      const next = new URL(location, current).toString();
      await assertPublicHttpUrl(next); // 每跳重校验
      current = next;
      continue;
    }
    return { status: res.status, body: await readBodyLimited(res, MAX_BODY_BYTES) };
  }
}

export function htmlToText(html: string): string {
  if (html.length > MAX_HTML_TO_TEXT_INPUT) html = html.slice(0, MAX_HTML_TO_TEXT_INPUT);
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n +/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function parseBingResults(html: string, limit: number): Array<{ url: string; title: string }> {
  const out: Array<{ url: string; title: string }> = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(/<h2[^>]*>\s*<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const url = m[1];
    if (/\.bing\.com|go\.microsoft\.com/.test(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, title: m[2].replace(/<[^>]+>/g, "").trim() });
    if (out.length >= limit) break;
  }
  return out;
}

/** 搜索 web（尽力而为），返回结果 URL 与标题。 */
export function createWebSearchTool(): ToolDefinition {
  return defineTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web and return a list of result URLs and titles. Use before web_fetch to find sources.",
    promptSnippet: "Search the web for sources",
    parameters: Type.Object({
      query: Type.String({ description: "The search query." }),
      count: Type.Optional(Type.Number({ description: "Max results (default 6)." })),
    }),
    async execute(_id, params: { query: string; count?: number }) {
      const limit = Math.min(Math.max(params.count ?? 6, 1), 10);
      try {
        const { status, body } = await fetchText(`https://www.bing.com/search?q=${encodeURIComponent(params.query)}`);
        const results = parseBingResults(body, limit);
        const text = results.length
          ? results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n")
          : `No results parsed (HTTP ${status}). Try a different query or fetch a known URL directly.`;
        return { content: [{ type: "text", text }], details: { results } };
      } catch (error) {
        return {
          content: [{ type: "text", text: `web_search failed: ${error instanceof Error ? error.message : error}` }],
          details: { results: [] as Array<{ url: string; title: string }> },
        };
      }
    },
  }) as unknown as ToolDefinition;
}

/** 抓取 URL 并返回可读文本的工具。 */
export function createWebFetchTool(maxChars = 6000): ToolDefinition {
  return defineTool({
    name: "web_fetch",
    label: "Web Fetch",
    description: "Fetch a URL and return its readable text content (HTML stripped, truncated).",
    promptSnippet: "Fetch a URL's text",
    parameters: Type.Object({
      url: Type.String({ description: "The absolute URL to fetch." }),
    }),
    async execute(_id, params: { url: string }) {
      try {
        const { status, body } = await fetchText(params.url);
        const text = htmlToText(body).slice(0, maxChars);
        return {
          content: [{ type: "text", text: `HTTP ${status} ${params.url}\n\n${text}` }],
          details: { status, url: params.url },
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `web_fetch failed for ${params.url}: ${error instanceof Error ? error.message : error}`,
            },
          ],
          details: { status: 0, url: params.url },
        };
      }
    },
  }) as unknown as ToolDefinition;
}

/** 组合两个 web 工具，供研究工作流的 agent 注入使用。 */
export function createWebTools(): ToolDefinition[] {
  return [createWebSearchTool(), createWebFetchTool()];
}
