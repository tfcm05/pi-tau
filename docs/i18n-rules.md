# I18N 规则（中文/英文判定）

> 本仓库是中文为主要面向用户的 TypeScript 扩展。永远先问：
> **这个字符串是「程序的词汇」、「对用户说的话」，还是「从外部透传的文本」？**

## 判定三步法

| 判断 | 答案 | 语言 | 理由 |
|---|---|---|---|
| 1. 它会被比较、存储、传给 SDK 吗？（`===`、对象键、JSON、函数入参） | 是 | **英文** | 翻译会切断程序逻辑 |
| 2. 它最终显示在终端/UI 给人看吗？（console 正文、命令描述、回退文案） | 是 | **中文** | 用户直接阅读 |
| 3. 它来自外部吗？（SDK 错误 `errorMessage`、模型输出、用户输入） | 是 | **原样透传** | 不是我们产生的文本 |

简单来说：**能被 `===` 的使用英文；用户阅读的使用中文；外部传入的无需更改。**

## 第一类：程序词汇 → 英文

参与程序语义，不得更改。典型：

- **类型字面量 / 联合类型值**：`"user" | "assistant" | "tool"`、`"text" | "toolCall" | "toolResult" | "error"`（`src/agents/agent/history.ts:1-3`）
- **判别值**：`block.type === "text"`、`role === "user"`——比较两侧必须一致
- **工具名 / 命令名 / workflow 名**：`"write"`, `"edit"`, `"plan"`, `"workflow"`
- **字段名 / JSON 键 / Symbol 键**：`message.role`、`options.maxEntries`
- **错误码**：`code: "MODEL_NOT_FOUND"` 这类机器可读标识
- **枚举常量值**：`kind: message.isError ? "error" : "toolResult"`

## 第二类：用户可见 → 中文

最终渲染给用户。典型：

- `console.warn` / `console.error` / `console.log` 的信息正文
- 命令描述（`command.description`）、UI 面板文案
- 回退展示文案：`"（无文本输出）"`（`src/agents/agent/history.ts:80`）
- 错误消息的人类可读部分（`message` 字段，区别于机器可读 `code`）
- 注释、JSDoc、文档（面向开发者，本项目全中文）

## 第三类：外部透传 → 原样不动

- SDK 传来的 `errorMessage`、`AgentSession` 的错误文本
- 模型输出内容（`block.text`）
- 用户输入

## 排除区：永远保持英文

下列区域是**给模型看的协议/引导文本**（模型以英文训练为主，保持英文语义最稳定），禁止改动：

| 排除区 | 位置 |
|---|---|
| 工具注册段（tool 描述） | `src/commands/tools/workflow.ts`（`defineTool`）、`src/commands/tools/control.ts` |
| guideline（`promptGuidelines` 的引导文本） | `src/commands/tools/workflow.ts`（`WORKFLOW_GATE_GUIDELINE`）、`src/agents/agent/structured.ts`、`src/commands/tools/control.ts` |
| 能力契约（capability-contract 的英文约定） | `src/workflow/contract/contract.ts` |
| plan-mode 模板 | `src/plan/`（含 ui.ts） |
| builtin workflows 的 meta/描述 | `src/workflow/patterns/builtin.ts`（`description` 字段）、`src/workflow/patterns/research/` |
| **运行时 `agent()` 提示词** | `src/workflow/`（`verify()`/`judgePanel()`/`completenessCheck()` 内传给 `agent()` 的 prompt）、`src/agents/agent/`（`Final output contract`、structured_output 修复提示、`Task label`） |
| **脚本/工具校验错误** | 脚本作者模型要读它才能改对脚本：`src/workflow/`、`src/workflow/script-worker.ts`、`src/infra/runtime/shared-store.ts`、`src/agents/agent/`、`src/commands/tools/workflow.ts`、`src/commands/tools/control.ts`、`src/workflow/patterns/builtin.ts` 中的 `throw new Error/TypeError/WorkflowError` |
| **工具返回值里的错误文本** | `src/workflow/patterns/research/web.ts`（`web_search`/`web_fetch` 抛出的串会作为工具结果回给模型） |

排除区的**注释**仍可中文——只保护传给模型的字符串，不保护代码注释。

**判定捷径**：问「这段文本会不会被送进模型的上下文？」——`throw` 出的校验错误、工具返回值、`agent()` 的 prompt 都会；`console.warn`/`log()` 只在人类终端出现，属第二类中文。

## 边界情况

- **错误对象里 code + message 混排**：`code` 英文、`message` 中文，两者职责不同。
- **console 前缀标签**：`[workflow]` 这类结构化前缀是英文标签（日志过滤器依赖），保留；后面的信息正文为中文。
- **命令描述里嵌工具名/参数名**：如 `"workflow"`、`{}` 语法本身不动，围绕它们的说明文字为中文。
- **包名 / 版本号 / 文件路径**：永远原样。

## 验收清单（review 时按此核对）

1. 所有 `===` 比较的字符串两侧未被改动 ✓
2. 所有传给 SDK / 落盘 / 作键的字符串仍是英文 ✓
3. 所有展示给用户的文案已中文 ✓
4. 排除区零改动（含注释内的协议描述不算）✓
5. `tsc --noEmit` 通过 ✓