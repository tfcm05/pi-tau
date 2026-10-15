/** 无 UI 自动分发开关（与 turn / dispatch 共享，避免循环依赖）。 */

/** 无 UI 时若要自动分发，显式设置此环境变量为 1/true/yes/on。默认留在规划模式。 */
export const PLAN_HEADLESS_AUTO_DISPATCH_ENV = "PI_PLAN_HEADLESS_AUTO_DISPATCH";

/**
 * 无交互 UI 时的分发策略。默认 stay，避免无头环境静默 DISPATCH_NOW。
 * 仅当 PI_PLAN_HEADLESS_AUTO_DISPATCH 为 1/true/yes/on 时才 dispatch。
 */
export function resolveHeadlessDispatchChoice(
  env: NodeJS.Dict<string> | Record<string, string | undefined> = process.env,
): "dispatch" | "stay" {
  const raw = String(env[PLAN_HEADLESS_AUTO_DISPATCH_ENV] ?? "").trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on") return "dispatch";
  return "stay";
}
