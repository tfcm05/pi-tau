/**
 * 权限模块自己的设置入口：规则文件路径、加载与保存。
 */

export {
  RULES_FILE_NAME,
  userConfigHome,
  userRulesDir,
  projectRulesDir,
  projectRootForMatch,
} from "./paths.js";
export { loadRuleSet, saveRuleSet, type LoadedRules } from "./load.js";
