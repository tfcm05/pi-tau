import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CapabilityClassification,
  CapabilitySupport,
  type OptionDescriptor,
  type StaticCapabilityFact,
  WORKFLOW_CAPABILITY_CONTRACT,
} from "./contract.js";

const GENERATED_MARKER = "<!-- GENERATED from WORKFLOW_CAPABILITY_CONTRACT; do not edit by hand. -->";
const TABLE_START = "<!-- BEGIN GENERATED SUPPORTED WORKFLOW CAPABILITIES -->";
const TABLE_END = "<!-- END GENERATED SUPPORTED WORKFLOW CAPABILITIES -->";

/** 约定生成的紧凑能力索引（包内相对路径）。 */
export const CAPABILITY_INDEX_PATH = "src/workflow/skills/workflow-authoring/references/capabilities.md";

/** 详尽生成能力参考（包内相对路径）。 */
export const CAPABILITY_DETAIL_PATH = "src/workflow/skills/workflow-authoring/references/capability-details.md";

/** 内嵌逐字节一致的“受支持能力表”的文档。 */
export const CAPABILITY_TABLE_PUBLICATION_PATHS = [
  CAPABILITY_INDEX_PATH,
  "README.md",
] as const;
/** 受漂移检查的全部生成能力发布面。 */
export const CAPABILITY_PUBLICATION_PATHS = [...CAPABILITY_TABLE_PUBLICATION_PATHS, CAPABILITY_DETAIL_PATH] as const;

function escapeTable(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function display(value: string | null): string {
  return value === null ? "—" : `\`${escapeTable(value)}\``;
}

function optionText(option: OptionDescriptor): string {
  const required = option.optional ? "optional" : "required";
  const defaultValue = option.default === null ? "" : `, default ${option.default}`;
  const constraints = option.constraints.length === 0 ? "" : `, ${option.constraints.join(", ")}`;
  const dynamic = option.dynamicReference === null ? "" : `, dynamic reference: ${option.dynamicReference}`;
  return `- \`${option.name}\`: ${option.type} (${required}${defaultValue}${constraints}${dynamic})`;
}

function compactOptions(fact: StaticCapabilityFact): string {
  if (!fact.options) return "—";
  return fact.options.options
    .map((option) => {
      const optionality = option.optional ? "optional" : "required";
      const defaultValue = option.default === null ? "" : `, default ${option.default}`;
      return `\`${escapeTable(option.name)}\`: ${escapeTable(option.type)} (${optionality}${escapeTable(defaultValue)})`;
    })
    .join("<br>");
}

function publishedFacts(): readonly StaticCapabilityFact[] {
  return WORKFLOW_CAPABILITY_CONTRACT.projectStaticReferenceFacts().filter(
    (fact) =>
      fact.support === CapabilitySupport.SUPPORTED &&
      (fact.classification === CapabilityClassification.RUNTIME_GLOBAL ||
        fact.classification === CapabilityClassification.WORKFLOW_TOOL_INPUT),
  );
}

/** 可嵌入每个公开文档面的逐字节一致生成块。 */
export function renderSupportedCapabilityTable(): string {
  const rows = publishedFacts().map(
    (fact) =>
      `| ${escapeTable(fact.label)} | ${fact.classification} | ${display(fact.signature)} | ${compactOptions(fact)} |`,
  );
  return `${TABLE_START}
| Name | Classification | Signature | Options and defaults |
| --- | --- | --- | --- |
${rows.join("\n")}
${TABLE_END}`;
}

function replaceSupportedCapabilityTable(document: string): string | null {
  const start = document.indexOf(TABLE_START);
  const end = document.indexOf(TABLE_END, start + TABLE_START.length);
  if (start < 0 || end < 0 || document.indexOf(TABLE_START, start + TABLE_START.length) >= 0) return null;
  const after = end + TABLE_END.length;
  return `${document.slice(0, start)}${renderSupportedCapabilityTable()}${document.slice(after)}`;
}

/** 仅重新生成约定内容，保留标记块周边手写说明文字。 */
export function writeWorkflowCapabilityPublications(root: string): void {
  for (const path of CAPABILITY_TABLE_PUBLICATION_PATHS) {
    const absolutePath = join(root, path);
    // 发布面可能被本地省略（如已删除的 docs/），跳过而非崩溃。
    if (!existsSync(absolutePath)) continue;
    if (path === CAPABILITY_INDEX_PATH) {
      writeFileSync(absolutePath, renderWorkflowCapabilityReference());
      continue;
    }
    const source = readFileSync(absolutePath, "utf8");
    const refreshed = replaceSupportedCapabilityTable(source);
    if (refreshed === null) throw new Error(`${path} 中缺少或重复了生成的 capability-table 锚点。`);
    writeFileSync(absolutePath, refreshed);
  }
  writeFileSync(join(root, CAPABILITY_DETAIL_PATH), renderWorkflowCapabilityDetails());
}

/** 按稳定发布顺序返回所有过期发布面，overrides 便于 CI 与测试使用。 */
export function checkWorkflowCapabilityPublications(
  root: string,
  overrides: Readonly<Partial<Record<(typeof CAPABILITY_PUBLICATION_PATHS)[number], string>>> = {},
): string[] {
  const stale: string[] = [];
  for (const path of CAPABILITY_TABLE_PUBLICATION_PATHS) {
    // 发布面可能被本地省略，缺失即不参与检查。
    if (!existsSync(join(root, path))) continue;
    const actual = overrides[path] ?? readFileSync(join(root, path), "utf8");
    if (path === CAPABILITY_INDEX_PATH) {
      if (actual !== renderWorkflowCapabilityReference()) stale.push(path);
      continue;
    }
    const refreshed = replaceSupportedCapabilityTable(actual);
    if (refreshed === null || refreshed !== actual) stale.push(path);
  }
  const details = overrides[CAPABILITY_DETAIL_PATH] ?? readFileSync(join(root, CAPABILITY_DETAIL_PATH), "utf8");
  if (details !== renderWorkflowCapabilityDetails()) stale.push(CAPABILITY_DETAIL_PATH);
  return stale;
}

function anchorFor(fact: StaticCapabilityFact): string {
  const anchor = fact.reference?.split("#")[1];
  if (!anchor) throw new Error(`static capability fact ${fact.id} has no reference anchor`);
  return anchor;
}

function detail(fact: StaticCapabilityFact): string {
  const lines = [
    `<a id="${anchorFor(fact)}"></a>`,
    `## ${fact.label}`,
    "",
    `- Classification: \`${fact.classification}\``,
    `- Support: \`${fact.support}\``,
    `- Signature: ${display(fact.signature)}`,
  ];
  if (fact.options) {
    lines.push(`- Option shape: \`${fact.options.id}\``, ...fact.options.options.map(optionText));
  }
  if (fact.constraints.length > 0) lines.push(...fact.constraints.map((constraint) => `- Constraints: ${constraint}`));
  if (fact.dynamicReference) {
    lines.push(
      `- Dynamic reference owner: \`${fact.dynamicReference.owner}\``,
      `- Item shape: \`${fact.dynamicReference.itemShape}\``,
      `- Future lookup connection: \`${fact.dynamicReference.connection}\``,
      "- Live values are not copied into static references.",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** 渲染紧凑能力索引：将精确查找导向详尽细节。 */
export function renderWorkflowCapabilityReference(): string {
  const { definition } = WORKFLOW_CAPABILITY_CONTRACT;
  return `${GENERATED_MARKER}
# Workflow capability index

Contract format: \`${definition.versions.format.version}\`<br>
Contract content / skill / extension: \`${definition.versions.content.version}\`

This compact generated index covers supported runtime globals and workflow tool inputs. For constraints, compatibility behavior, internal boundaries, and dynamic reference ownership see the [exhaustive facts](capability-details.md).

## Supported capability index

${renderSupportedCapabilityTable()}
`;
}

/** 渲染详尽的静态实例视图与稳定锚点，活目录保留为动态引用。 */
export function renderWorkflowCapabilityDetails(): string {
  const { definition } = WORKFLOW_CAPABILITY_CONTRACT;
  const facts = WORKFLOW_CAPABILITY_CONTRACT.projectStaticReferenceFacts();

  return `${GENERATED_MARKER}
# Workflow exhaustive capability facts

Contract format: \`${definition.versions.format.version}\`<br>
Contract content / skill / extension: \`${definition.versions.content.version}\`

Each fact below is projected from the installed extension's capability contract. Put interpretive judgment in the [hand-written reference](runtime.md) beside this file.

${facts.map(detail).join("\n")}`;
}
