/**
 * 询问（ask）底层模块：问题 schema、校验、宿主界面交互与 `ask` 工具注册。
 * 不依赖 Goal 或其他上层模式。
 */

export {
  ASK,
  LATER,
  questionSchema,
  validateQuestion,
  describeQuestion,
  ask,
  type Question,
} from "./questions.js";
export { ASK_TOOL_DESCRIPTION, createAskTool, registerAskTool } from "./tool.js";
