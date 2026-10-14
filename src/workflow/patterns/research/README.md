# `src/workflow/patterns/research/` — deep-research 模式与联网工具

`deep-research` 内置模式的脚本生成器，以及配套的真实联网工具
（`web_search` / `web_fetch`，在**宿主进程**执行，注入子代理的工具环境）。

## 文件分工

| 文件 | 职责 |
|---|---|
| `index.ts` | `generateDeepResearchWorkflow()`：返回静态脚本源码。输入一律来自 `args`（`question`/`angles`/`minSupport`），问题从不经字符串插值进入源码，无转义风险；web 工具在运行时经 agent 的 `tools` 选项注入 |
| `web.ts` | 联网工具实现：`createWebSearchTool`（Bing HTML 解析）、`createWebFetchTool`（抓取 + `htmlToText`，默认截 6000 字符）、`createWebTools`（两者打包）；`assertPublicHttpUrl` 拦内网/非 http(s) URL（SSRF 闸门） |

## 生成的脚本形状

```text
meta: { name: 'deep_research', phases: [Queries, Gather, Verify, Report] }

phase('Queries')   规划 agent（schema 约束）产出 angles 个多角度查询
phase('Gather')    parallel 扇出：每个查询一个带 web 工具的 agent
phase('Verify')    交叉核验：每条主张至少 minSupport 个独立来源
phase('Report')    汇总成带来源的答案
```

工具注入路径：`builtin.ts` 解析 `name: "deep-research"` 时返回
`tools: [...createCodingTools(cwd), ...createWebTools()]` 与
`toolset: "web-research"` 标签，运行时凭标签重解析工具环境。

## 对外接口与依赖

- 经 `src/index.ts` 导出：`generateDeepResearchWorkflow`、`createWebSearchTool`、
  `createWebFetchTool`、`createWebTools`。
- `web.ts` 的 `assertPublicHttpUrl`/`htmlToText`/`parseBingResults` 是目录级导出
  （测试直达），不进 `src/index.ts`。
- → `@earendil-works/pi-coding-agent`（`defineTool`）；不依赖 workflow 执行器——
  产出的是脚本字符串与工具定义，由调用方交给 `manager`/`runWorkflow` 执行。
