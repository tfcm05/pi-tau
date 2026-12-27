/**
 * 研究工作流使用的真实 web 工具。它们在扩展宿主进程（有网络访问）中执行，
 * 而非 subagent 沙箱，故经 Node 的 fetch 发起真实 HTTP 请求。
 *
 * - web_search: 尽力而为的 Bing HTML 抓取 -> 结果 {url, title}
 * - web_fetch:  抓取 URL 并返回可读文本（剥 HTML、截断）
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertPublicHttpUrl } from "../../infra/runtime/public-url.js";
import { markWebTool } from "../../../sandbox/web-tools.js";

export { assertPublicHttpUrl, isPrivateIp, looksLikePublicHttpUrl } from "../../infra/runtime/public-url.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

/** 重定向手动跟随上限（3xx 跳数）。 */
const MAX_REDIRECTS = 5;
/** 响应体上限 2MB：content-length 预检 + 流式累积双重拦截。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** htmlToText 输入护栏：超过 10MB 先截断再做全量 regex。 */
const MAX_HTML_TO_TEXT_INPUT = 10 * 1024 * 1024;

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
    annotations: { openWorldHint: true, readOnlyHint: true },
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
    annotations: { openWorldHint: true, readOnlyHint: true },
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

/** 组合两个 web 工具，供研究工作流的 agent 注入使用；打上联网标记，装配期靠它认。 */
export function createWebTools(): ToolDefinition[] {
  return [markWebTool(createWebSearchTool()), markWebTool(createWebFetchTool())];
}
