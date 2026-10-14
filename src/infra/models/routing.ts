/**
 * workflow 的阶段级模型路由：允许不同阶段使用不同模型。
 */

export interface ModelRoute {
  /** 阶段名模式（正则或精确匹配）。 */
  phasePattern: string;
  /** 该阶段使用的模型。 */
  model: string;
  /** 是否使用正则匹配。 */
  useRegex?: boolean;
}

export interface ModelRoutingConfig {
  /** 所有阶段的默认模型。 */
  defaultModel?: string;
  /** 按阶段的模型覆盖。 */
  routes: ModelRoute[];
}

/**
 * 解析给定阶段应使用的模型。
 */
export function resolveModelForPhase(phase: string | undefined, config: ModelRoutingConfig): string | undefined {
  if (!phase || !config.routes.length) {
    return config.defaultModel;
  }

  for (const route of config.routes) {
    if (route.useRegex) {
      try {
        const regex = new RegExp(route.phasePattern, "i");
        if (regex.test(phase)) {
          return route.model;
        }
      } catch {
      // 无效正则，跳过
      }
    } else if (phase === route.phasePattern) {
      // 精确、区分大小写的匹配——阶段标题是作者可控的字面量，模糊
      // 子串匹配只会导致错误路由（如 “analyze” 误中 “analyze-deep”
      // 或反之）。需要模糊匹配时请用正则分支。
      return route.model;
    }
  }

  return config.defaultModel;
}

/**
 * 从 workflow meta 解析模型路由：meta.phases[].model 提供按阶段模型，
 * meta.model 提供顶层默认（无阶段路由命中时使用）。
 */
export function parseModelRoutingFromMeta(
  phases?: Array<{ title: string; model?: string }>,
  defaultModel?: string,
): ModelRoutingConfig {
  const routes: ModelRoute[] = [];

  if (phases) {
    for (const phase of phases) {
      if (phase.model) {
        routes.push({
          phasePattern: phase.title,
          model: phase.model,
        });
      }
    }
  }

  return { defaultModel, routes };
}
