/** 检查文档命名、仓库内链接及正式规范的过程标记。 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const root = process.cwd();
const docsRoot = join(root, "docs");
const design = join(docsRoot, "design");
const designIndex = join(design, "index.md");
const findings: string[] = [];

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name.startsWith(".")) return [];
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
  });
}

function prose(path: string): string[] {
  let fence: string | undefined;
  return readFileSync(path, "utf8").split(/\r?\n/).map((line) => {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return "";
    }
    if (!marker) return line;
    fence = marker[1];
    return "";
  });
}

// 仓库文档用普通 Markdown 链接（含图片及引用定义）；不把代码示例、远端网址、普通路径名当链接。
function linkTargets(line: string): string[] {
  const text = line.replace(/(^|[^`])(`+)(.*?)\2(?!`)/g, "$1");
  const inline = /\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))/g;
  const reference = /^\s{0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|([^\s]+))/.exec(text);
  return [...text.matchAll(inline), ...(reference ? [reference] : [])].map((m) => m[1] ?? m[2]);
}

const headings = new Map<string, Set<string>>();
function anchors(path: string): Set<string> {
  const cached = headings.get(path);
  if (cached) return cached;
  const found = new Set<string>();
  for (const line of prose(path)) {
    for (const [, id] of line.matchAll(/<(?:a|span)\s+(?:id|name)=["']([^"']+)["']/g)) found.add(id);
    const title = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (!title) continue;
    const slug = title.toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, "").replaceAll(" ", "-");
    let unique = slug;
    for (let i = 1; found.has(unique); i++) unique = `${slug}-${i}`;
    found.add(unique);
  }
  headings.set(path, found);
  return found;
}

const docs = [join(root, "README.md"), ...markdownFiles(docsRoot), ...markdownFiles(join(root, "src", "workflow", "skills"))];
const listedDesignPaths = new Set<string>();
const processMarker = /\b(?:Phase|Stage|MVP|TODO|FIXME)\b|阶段\s*(?:[A-H]\d*\b|[一二三四五六七八九十]+[：:])|已确认缺陷|测试基线|实施顺序|尚未实现|待实现/;
let localLinks = 0;

for (const doc of docs) {
  const name = relative(root, doc);
  if (doc.startsWith(docsRoot + sep) && !/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(basename(doc))) {
    findings.push(`${name}: docs/ 下的 Markdown 文件须使用英文小写文件名，可用数字和连字符`);
  }
  if (doc.startsWith(design + sep)) {
    // 连示例中也不允许混入工程过程；普通工作流的 phase() 不属于过程标记。
    readFileSync(doc, "utf8").split(/\r?\n/).forEach((line, index) => {
      const marker = line.match(processMarker)?.[0];
      if (marker) findings.push(`${name}:${index + 1}: 正式规范不得含开发过程标记「${marker}」`);
    });
  }
  prose(doc).forEach((line, index) => {
    for (const raw of linkTargets(line)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw)) continue;
      localLinks++;
      const report = (reason: string) => findings.push(`${name}:${index + 1}: ${reason}：${raw}`);
      try {
        const [location, fragment = ""] = raw.split(/#(.*)/s);
        const path = decodeURIComponent(location.split("?")[0]);
        const target = path ? resolve(dirname(doc), path) : doc;
        if (isAbsolute(path) || (target !== root && !target.startsWith(root + sep)) || !existsSync(target)) {
          report("仓库内链接目标不存在");
          continue;
        }
        if (fragment && extname(target) === ".md" && !anchors(target).has(decodeURIComponent(fragment))) report("标题锚点不存在");
        if (doc === designIndex) listedDesignPaths.add(target);
      } catch {
        report("链接无法解析");
      }
    }
  });
}

for (const doc of markdownFiles(design)) {
  if (doc !== designIndex && !listedDesignPaths.has(doc)) findings.push(`${relative(root, doc)}: 不在正式规范的权威索引中`);
}

if (findings.length) {
  for (const finding of findings) console.error(finding);
  process.exitCode = 1;
} else {
  console.log(`docs:structure — ${docs.length} 份文档与 ${localLinks} 条本地链接检查通过。`);
}
