#!/usr/bin/env tsx
/**
 * 重新生成（或校验）WORKFLOW_CAPABILITY_CONTRACT 的发布面。
 *
 *   npm run docs:generate   写回 src/workflow/skills/ 与 README.md
 *   npm run docs:check      只检查是否过期，不改文件（过期则退出码 1）
 *
 * 能力定义改了之后，这两个 Markdown 必须跟着重刷，否则 skill 文档会漏掉新能力。
 */
import process from "node:process";
import {
  CAPABILITY_PUBLICATION_PATHS,
  checkWorkflowCapabilityPublications,
  writeWorkflowCapabilityPublications,
} from "../src/workflow/contract/reference.js";

const root = process.cwd();
const checkOnly = process.argv.includes("--check");

if (!checkOnly) {
  writeWorkflowCapabilityPublications(root);
  console.log(`docs:generate — 已刷新 ${CAPABILITY_PUBLICATION_PATHS.length} 个发布面：`);
  for (const path of CAPABILITY_PUBLICATION_PATHS) console.log(`  ${path}`);
  process.exit(0);
}

const stale = checkWorkflowCapabilityPublications(root);
if (stale.length === 0) {
  console.log("docs:check — 全部同步。");
  process.exit(0);
}
console.error("docs:check — 以下发布面已过期，请运行 npm run docs:generate：");
for (const path of stale) console.error(`  ${path}`);
process.exit(1);
