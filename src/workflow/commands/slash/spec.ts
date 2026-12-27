/**
 * 斜杠命令的子命令规格：索引 / 用法行 / 帮助卡。
 * 子命令的解析、补全与帮助只在这里实现一次。
 */

export interface SubcommandSpec {
  name: string;
  usage?: string;
  summary: string;
  aliases: readonly string[];
}

/** 名称与别名 → 规范名（别名小写）。两张表都靠它做保留字判断与分发。 */
export function buildSubcommandIndex<T extends SubcommandSpec>(specs: readonly T[]): Map<string, T["name"]> {
  const index = new Map<string, T["name"]>();
  for (const spec of specs) {
    index.set(spec.name, spec.name);
    for (const alias of spec.aliases) index.set(alias.toLowerCase(), spec.name);
  }
  return index;
}

/** `/cmd name usage`，无 usage 时省略尾巴。 */
export function subUsage(command: string, spec: Pick<SubcommandSpec, "name" | "usage">): string {
  return spec.usage ? `/${command} ${spec.name} ${spec.usage}` : `/${command} ${spec.name}`;
}

/**
 * 斜杠列表里展示的 description（短说明 + 参数提示）。
 *
 * 官方扩展路径里 `registerCommand` 会把多余字段存进命令对象，但 interactive-mode 转成
 * SlashCommand 时**不拷贝** argumentHint（只拷 description + getArgumentCompletions），
 * 所以注册时要把 hint 拼进 description，输入 `/` 才能看见。宿主以后透传 argumentHint
 * 时改回只传短说明即可。
 */
export function listDescription(description: string, argumentHint: string): string {
  return `${description} ${argumentHint}`;
}

/** 多行帮助卡：短标题 + 对齐用法列 + 若干补充行。 */
export function renderHelpCard(headline: string, rows: readonly { usage: string; summary: string }[], footer: readonly string[]): string {
  const width = Math.max(...rows.map((row) => row.usage.length));
  const body = rows.map((row) => `  ${row.usage.padEnd(width)}  ${row.summary}`).join("\n");
  return [headline, "", "用法", body, "", ...footer].join("\n");
}

/** 宿主 AutocompleteItem 形状（不依赖 pi-tui）。 */
export interface Completion {
  value: string;
  label: string;
  description?: string;
}

/** `head rest` 拆分：有第二层参数时返回首词与小写第二词前缀。 */
export function splitArgument(prefix: string): { head: string; second: string } | undefined {
  const m = /^(\S+)(\s+)(.*)$/.exec(prefix.replace(/^\s+/, ""));
  if (!m) return undefined;
  return { head: m[1] ?? "", second: (m[3] ?? "").match(/^\S*/)?.[0]?.toLowerCase() ?? "" };
}

/** 首层补全：按前缀列出子命令名；无匹配返回 null。 */
export function completeSubcommands(specs: readonly SubcommandSpec[], prefix: string): Completion[] | null {
  const p = prefix.toLowerCase();
  const items = specs
    .filter((spec) => !p || spec.name.toLowerCase().startsWith(p))
    .map((spec) => ({ value: spec.name, label: spec.name, description: spec.summary }));
  return items.length ? items : null;
}

/** 第二层补全：`value` 拼成 `${head} ${value}`（宿主整段替换 argumentPrefix）。 */
export function completeSecondArg(
  head: string,
  candidates: readonly { value: string; description?: string; fallbackDescription?: string }[],
  second: string,
): Completion[] | null {
  const items = candidates
    .filter((c) => c.value.toLowerCase().startsWith(second))
    .map((c) => ({
      value: `${head} ${c.value}`,
      label: c.value,
      description: c.description ?? c.fallbackDescription,
    }));
  return items.length ? items : null;
}
