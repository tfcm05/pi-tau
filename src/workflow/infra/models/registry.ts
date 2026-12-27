/**
 * pi SDK 中 `ModelRegistry` 的适配层：回退注册表、`runtimeOf` 与可用模型清单。
 *
 * 职责：构建进程级回退注册表、取出门面背后的 `ModelRuntime`、把 SDK
 * 把 `Model` 映射为与 SDK 无关的 `RankableModel`，该映射只在这里实现。
 *
 * 依赖方向：`tier.ts` 依赖 `registry.ts`，因为档位排名需要可用模型清单。本文件只
 * `import type` 引入 tier.ts 的 `RankableModel`，运行时不会形成循环依赖。
 */
import { join } from "node:path";
import {
  getAgentDir,
  ModelRegistry,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { canonicalModelSpec } from "./spec.js";
import type { RankableModel } from "./tier.js";

// pi >= 0.80.8：ModelRegistry 是架在异步创建的 ModelRuntime 之上的
// 同步门面（AuthStorage/ModelRegistry.create 已移除）。磁盘回落是惰性
// 构建的：同步调用方先看到 []，待其解析完成才能读到真实规格。
let fallbackRuntimePromise: Promise<ModelRuntime> | undefined;
let fallbackRegistry: ModelRegistry | undefined;
let warnedNoRuntime = false;

export function ensureFallbackRegistry(): Promise<ModelRegistry> {
  if (!fallbackRuntimePromise) {
    const dir = getAgentDir();
    // 与 createAgentSession 默认使用的 auth.json/models.json 相同，
    // 因此在此处解析的模型携带有效凭据。
    fallbackRuntimePromise = (async () => {
      const runtime = await ModelRuntime.create({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
      });
      // 预热可用性快照，使门面的同步 getAvailable() 在
      // 该 promise 解析后立即有数据可读。
      await runtime.getAvailable().catch(() => {});
      return runtime;
    })();
    // 不缓存被拒绝的结果：否则一次瞬态失败（例如 auth.json 被锁定）会让回退机制在进程
    // 剩余时间里一直失效。
    fallbackRuntimePromise.catch(() => {
      fallbackRuntimePromise = undefined;
    });
  }
  return fallbackRuntimePromise.then((runtime) => {
    fallbackRegistry ??= new ModelRegistry(runtime);
    return fallbackRegistry;
  });
}

/**
 * 注册表门面背后的 ModelRuntime。pi 的 ModelRegistry 不公开运行时，
 * 只好取私有字段（自 0.80.8 起稳定），子代理会话需要它以共享宿主
 * 会话的目录与鉴权（自 0.80.8 起 createAgentSession 接收
 * modelRuntime 而非 registry）。
 *
 * 导出以便测试固定这一 pi 内部约定：只要类型转型存在，tsc 与基于 mock 的测试都察觉不到
 * pi 重命名字段，而运行时的后果是静默的：子代理回退到默认运行时，扩展注册的提供商从路由
 * 中消失。
 */
export function runtimeOf(registry: ModelRegistry): ModelRuntime | undefined {
  const runtime = (registry as unknown as { runtime?: ModelRuntime }).runtime;
  if (!runtime && !warnedNoRuntime) {
    warnedNoRuntime = true;
    console.warn(
      "[workflow] ModelRegistry 不再携带私有 `runtime` 字段（pi 内部实现已变更）；子代理回落到默认构建的 runtime，可能缺少扩展注册的提供商",
    );
  }
  return runtime;
}

/**
 * 列出用户当前可用的模型（已配置鉴权的），只保留档位排名所需的
 * 最小字段：标准规格、输出价格与上下文窗口。这是 SDK `Model`
 * 映射为 SDK 无关 `RankableModel` 的唯一位置。尽力而为：
 * 注册表无法构建（或磁盘回落仍在初始化）时返回 []。
 */
export function listAvailableModels(registry?: ModelRegistry): RankableModel[] {
  try {
    const modelRegistry = registry ?? fallbackRegistry;
    if (!modelRegistry) {
      // 启动异步回落构建，本次调用报告 []，后续调用
      // （例如工具的惰性 promptGuidelines 重读）会看到真实规格。
      void ensureFallbackRegistry().catch(() => {});
      return [];
    }
    return modelRegistry.getAvailable().map((model) => ({
      spec: canonicalModelSpec(model),
      costOutput: model.cost?.output,
      contextWindow: model.contextWindow,
    }));
  } catch {
    return [];
  }
}

/**
 * 以 `provider/modelId` 规格的形式列出用户当前可用的模型，
 * 供 workflow 作者了解代理可路由到哪些模型。尽力而为：
 * 注册表无法构建时返回 []。
 */
export function listAvailableModelSpecs(registry?: ModelRegistry): string[] {
  return listAvailableModels(registry).map((model) => model.spec);
}
