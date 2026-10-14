import type { Api, Model } from "@earendil-works/pi-ai";
import { modelsAreEqual } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { WorkflowError, WorkflowErrorCode } from "../runtime/errors.js";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ModelThinkingLevel = (typeof THINKING_LEVELS)[number];

/** 校验独立的脚本/SDK 选项，不改动 model-id 解析。 */
export function validateThinkingLevel(value: unknown): asserts value is ModelThinkingLevel | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !(THINKING_LEVELS as readonly string[]).includes(value)) {
    throw new WorkflowError(
      `agent thinking must be one of: ${THINKING_LEVELS.join(", ")}`,
      WorkflowErrorCode.SCRIPT_VALIDATION_ERROR,
      { recoverable: false },
    );
  }
}

export interface ResolvedModelSpec {
  requestedSpec: string;
  model?: Model<Api>;
  thinkingLevel?: ModelThinkingLevel;
  resolvedSpec?: string;
  warning?: string;
  error?: string;
}

interface ParseModelPatternOptions {
  allowInvalidThinkingLevelFallback?: boolean;
}

interface ParsedModelPattern {
  model?: Model<Api>;
  thinkingLevel?: ModelThinkingLevel;
  warning?: string;
}

const DEFAULT_MODEL_PER_PROVIDER: Record<string, string> = {
  
};

export function isThinkingLevel(value: string): value is ModelThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

export function formatModelSpecWithThinking(modelSpec: string, thinkingLevel: ModelThinkingLevel | undefined): string {
  return thinkingLevel ? `${modelSpec}:${thinkingLevel}` : modelSpec;
}

export function canonicalModelSpec(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
}

/**
 * 拆分已存储的档位规格，供展示/编辑。确切的已知模型规格优先，
 * 使合法含冒号的模型 id 不被误判为思考级别。
 */
export function splitModelSpecThinking(
  spec: string | undefined,
  knownModelSpecs?: readonly string[],
): { modelSpec: string; thinkingLevel?: ModelThinkingLevel } {
  const trimmed = spec?.trim() ?? "";
  if (!trimmed) return { modelSpec: "", thinkingLevel: undefined };

  const known = knownModelSpecs ? new Set(knownModelSpecs) : undefined;
  if (known?.has(trimmed)) return { modelSpec: trimmed, thinkingLevel: undefined };

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon === -1) return { modelSpec: trimmed, thinkingLevel: undefined };

  const prefix = trimmed.slice(0, lastColon);
  const suffix = trimmed.slice(lastColon + 1);
  if (!prefix || !isThinkingLevel(suffix)) return { modelSpec: trimmed, thinkingLevel: undefined };
  if (known && !known.has(prefix)) return { modelSpec: trimmed, thinkingLevel: undefined };
  return { modelSpec: prefix, thinkingLevel: suffix };
}

function isAlias(id: string): boolean {
  if (id.endsWith("-latest")) return true;
  return !/-\d{8}$/.test(id);
}

function findExactModelReferenceMatch(modelReference: string, availableModels: Model<Api>[]): Model<Api> | undefined {
  const trimmedReference = modelReference.trim();
  if (!trimmedReference) return undefined;
  const normalizedReference = trimmedReference.toLowerCase();

  const canonicalMatches = availableModels.filter(
    (model) => canonicalModelSpec(model).toLowerCase() === normalizedReference,
  );
  if (canonicalMatches.length === 1) return canonicalMatches[0];
  if (canonicalMatches.length > 1) return undefined;

  const slashIndex = trimmedReference.indexOf("/");
  if (slashIndex !== -1) {
    const provider = trimmedReference.slice(0, slashIndex).trim();
    const modelId = trimmedReference.slice(slashIndex + 1).trim();
    if (provider && modelId) {
      const providerMatches = availableModels.filter(
        (model) =>
          model.provider.toLowerCase() === provider.toLowerCase() && model.id.toLowerCase() === modelId.toLowerCase(),
      );
      if (providerMatches.length === 1) return providerMatches[0];
      if (providerMatches.length > 1) return undefined;
    }
  }

  const idMatches = availableModels.filter((model) => model.id.toLowerCase() === normalizedReference);
  return idMatches.length === 1 ? idMatches[0] : undefined;
}

function tryMatchModel(
  modelPattern: string,
  availableModels: Model<Api>[],
  preferredProvider?: string,
): Model<Api> | undefined {
  const exactMatch = findExactModelReferenceMatch(modelPattern, availableModels);
  if (exactMatch) return exactMatch;

  const normalizedPattern = modelPattern.toLowerCase();
  const matches = availableModels.filter(
    (model) =>
      model.id.toLowerCase().includes(normalizedPattern) || model.name?.toLowerCase().includes(normalizedPattern),
  );
  const preferredMatches = preferredProvider
    ? matches.filter((model) => model.provider.toLowerCase() === preferredProvider.toLowerCase())
    : [];
  const rankedMatches = preferredMatches.length > 0 ? preferredMatches : matches;
  if (rankedMatches.length === 0) return undefined;

  const aliases = rankedMatches.filter((model) => isAlias(model.id));
  if (aliases.length > 0) {
    aliases.sort((a, b) => b.id.localeCompare(a.id));
    return aliases[0];
  }

  const datedVersions = rankedMatches.filter((model) => !isAlias(model.id));
  datedVersions.sort((a, b) => b.id.localeCompare(a.id));
  return datedVersions[0];
}

function parseModelPattern(
  pattern: string,
  availableModels: Model<Api>[],
  options?: ParseModelPatternOptions & { preferredProvider?: string },
): ParsedModelPattern {
  const exactMatch = tryMatchModel(pattern, availableModels, options?.preferredProvider);
  if (exactMatch) return { model: exactMatch };

  const lastColonIndex = pattern.lastIndexOf(":");
  if (lastColonIndex === -1) return {};

  const prefix = pattern.slice(0, lastColonIndex);
  const suffix = pattern.slice(lastColonIndex + 1);
  if (isThinkingLevel(suffix)) {
    const result = parseModelPattern(prefix, availableModels, options);
    if (!result.model) return result;
    return {
      model: result.model,
      thinkingLevel: result.warning ? undefined : suffix,
      warning: result.warning,
    };
  }

  if (options?.allowInvalidThinkingLevelFallback === false) return {};

  const result = parseModelPattern(prefix, availableModels, options);
  if (!result.model) return result;
  return {
    model: result.model,
    warning: `Invalid thinking level "${suffix}" in pattern "${pattern}". Using default instead.`,
  };
}

function buildFallbackModel(provider: string, modelId: string, availableModels: Model<Api>[]): Model<Api> | undefined {
  const providerModels = availableModels.filter((model) => model.provider === provider);
  if (providerModels.length === 0) return undefined;
  const defaultId = DEFAULT_MODEL_PER_PROVIDER[provider];
  const baseModel = defaultId
    ? (providerModels.find((model) => model.id === defaultId) ?? providerModels[0])
    : providerModels[0];
  return { ...baseModel, id: modelId, name: modelId };
}

/**
 * 用与 Pi CLI `--model` 相同的面向用户文法解析 workflow 模型档位/代理
 * 模型字符串：`provider/modelId[:thinking]`、裸模型 id、模糊模式，
 * 以及精确的含冒号模型 id。
 * 
 * 这是 pi-coding-agent 的 `resolveCliModel`（core/model-resolver.ts）的手工移植。
 */
export function resolveModelSpecWithThinking(
  spec: string,
  modelRegistry: Pick<ModelRegistry, "getAll"> & Partial<Pick<ModelRegistry, "hasConfiguredAuth">>,
  options?: { preferredProvider?: string },
): ResolvedModelSpec {
  const requestedSpec = spec.trim();
  if (!requestedSpec) return { requestedSpec, error: "No model spec provided." };

  const availableModels = modelRegistry.getAll();
  if (availableModels.length === 0) {
    return {
      requestedSpec,
      error: "No models available. Check your installation or add models to models.json.",
    };
  }

  const providerMap = new Map<string, string>();
  for (const model of availableModels) {
    providerMap.set(model.provider.toLowerCase(), model.provider);
  }

  let provider: string | undefined;
  let pattern = requestedSpec;
  let inferredProvider = false;
  const slashIndex = requestedSpec.indexOf("/");
  if (slashIndex !== -1) {
    const maybeProvider = requestedSpec.slice(0, slashIndex);
    const canonicalProvider = providerMap.get(maybeProvider.toLowerCase());
    if (canonicalProvider) {
      provider = canonicalProvider;
      pattern = requestedSpec.slice(slashIndex + 1);
      inferredProvider = true;
    }
  }

  if (!provider) {
    const exact = findExactModelReferenceMatch(requestedSpec, availableModels);
    if (exact) {
      return { requestedSpec, model: exact, resolvedSpec: canonicalModelSpec(exact) };
    }
  }

  const candidates = provider ? availableModels.filter((model) => model.provider === provider) : availableModels;
  const { model, thinkingLevel, warning } = parseModelPattern(pattern, candidates, {
    allowInvalidThinkingLevelFallback: false,
    ...(provider === undefined ? { preferredProvider: options?.preferredProvider } : {}),
  });
  if (model) {
    // 提供商由斜杠前缀推断而来（如 "moonshotai/kimi-k3"），但
    // "moonshotai" 既可能是真正的提供商名，也可能是聚合商复合模型 id
    // 中的厂商段（OpenRouter 等以 "vendor/model" 命名模型）。若推断的
    // 提供商没有已配置鉴权，而完全相同的字符串同时也是另一已鉴权
    // 提供商上的字面模型 id，则优先选后者——否则把该斜杠前缀当作
    // 提供商时，会静默解析到未鉴权的原生提供商，而非调用方实际
    // 有权的聚合商。
    if (inferredProvider && modelRegistry.hasConfiguredAuth && !modelRegistry.hasConfiguredAuth(model)) {
      const rawExactMatches = availableModels.filter(
        (candidate) => candidate.id.toLowerCase() === requestedSpec.toLowerCase() && !modelsAreEqual(candidate, model),
      );
      const authenticatedRawMatches = rawExactMatches.filter((candidate) =>
        modelRegistry.hasConfiguredAuth?.(candidate),
      );
      if (authenticatedRawMatches.length === 1) {
        const preferred = authenticatedRawMatches[0];
        return { requestedSpec, model: preferred, resolvedSpec: canonicalModelSpec(preferred) };
      }
    }
    return {
      requestedSpec,
      model,
      thinkingLevel,
      warning,
      resolvedSpec: formatModelSpecWithThinking(canonicalModelSpec(model), thinkingLevel),
    };
  }

  if (inferredProvider) {
    const exact = findExactModelReferenceMatch(requestedSpec, availableModels);
    if (exact) {
      return { requestedSpec, model: exact, resolvedSpec: canonicalModelSpec(exact) };
    }

    const fallback = parseModelPattern(requestedSpec, availableModels, {
      allowInvalidThinkingLevelFallback: false,
      preferredProvider: options?.preferredProvider,
    });
    if (fallback.model) {
      return {
        requestedSpec,
        model: fallback.model,
        thinkingLevel: fallback.thinkingLevel,
        warning: fallback.warning,
        resolvedSpec: formatModelSpecWithThinking(canonicalModelSpec(fallback.model), fallback.thinkingLevel),
      };
    }
  }

  if (provider) {
    let fallbackPattern = pattern;
    let fallbackThinking: ModelThinkingLevel | undefined;
    const lastColon = pattern.lastIndexOf(":");
    if (lastColon !== -1) {
      const suffix = pattern.slice(lastColon + 1);
      if (isThinkingLevel(suffix)) {
        fallbackPattern = pattern.slice(0, lastColon);
        fallbackThinking = suffix;
      }
    }

    const fallbackModel = buildFallbackModel(provider, fallbackPattern, availableModels);
    if (fallbackModel) {
      const modelWithReasoning =
        fallbackThinking && fallbackThinking !== "off" ? { ...fallbackModel, reasoning: true } : fallbackModel;
      const fallbackWarning = warning
        ? `${warning} Model "${fallbackPattern}" not found for provider "${provider}". Using custom model id.`
        : `Model "${fallbackPattern}" not found for provider "${provider}". Using custom model id.`;
      return {
        requestedSpec,
        model: modelWithReasoning,
        thinkingLevel: fallbackThinking,
        warning: fallbackWarning,
        resolvedSpec: formatModelSpecWithThinking(canonicalModelSpec(modelWithReasoning), fallbackThinking),
      };
    }
  }

  const display = provider ? `${provider}/${pattern}` : requestedSpec;
  return {
    requestedSpec,
    warning,
    error: `Model "${display}" not found. Use /workflows-models to choose an available model.`,
  };
}
