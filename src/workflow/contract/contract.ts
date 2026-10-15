import packageJson from "../../../package.json" with { type: "json" };
import {
  CapabilityClassification,
  CapabilityOrigin,
  CapabilitySupport,
  DiagnosticSeverity,
  DiscoveryPlacement,
  RuntimeTransport,
} from "./capabilities.js";
import { WorkflowCapabilityContractError } from "../../infra/runtime/errors.js";

/** 重新导出、供约定消费者使用的能力域。 */
export {
  CapabilityClassification,
  CapabilityOrigin,
  CapabilitySupport,
  DiagnosticSeverity,
  DiscoveryPlacement,
  RuntimeTransport,
} from "./capabilities.js";

/** 行为自某个版本起存在（present-at）的版本标记。 */
export interface PresentAtVersion {
  kind: "present-at";
  version: string;
}

/** 一个具名选项及其可安全公布的事实。 */
export interface OptionDescriptor {
  name: string;
  type: string;
  optional: boolean;
  default: string | null;
  constraints: readonly string[];
  dynamicReference: "model-routes" | "agent-types" | null;
}

/** 可由能力描述符引用的可复用选项组。 */
export interface OptionShape {
  id:
    | "agent-options"
    | "checkpoint-options"
    | "phase-options"
    | "verify-options"
    | "judge-panel-options"
    | "loop-until-dry-options"
    | "retry-options"
    | "gate-options";
  options: readonly OptionDescriptor[];
}

/** 单个工作流能力及其证据的权威声明。 */
export interface CapabilityDescriptor {
  id: `workflow.${string}`;
  label: string;
  classification: CapabilityClassification;
  support: CapabilitySupport;
  discovery: DiscoveryPlacement;
  origin: CapabilityOrigin;
  lifecycle: PresentAtVersion;
  signature: string | null;
  optionShape: OptionShape["id"] | null;
  constraints: readonly string[];
  enforcementOwner: string;
  runtimeBinding: { global: string; implementation: string; transport: RuntimeTransport; allowsUndefined?: true } | null;
  behaviorEvidence: readonly string[];
  staticReference: { path: string; anchor: string } | null;
  dynamicReference: "model-routes" | "agent-types" | null;
}

/** 活目录的所有权与条目形状（静态文档不得内嵌其值）。 */
export interface DynamicReferenceDescriptor {
  id: "model-routes" | "agent-types";
  owner: "model-tier-config" | "agent-registry";
  itemShape: string;
  connection: string;
  items?: never;
}

/** 供运行时组装与生成文档使用的带版本纯数据源。 */
export interface WorkflowCapabilityDefinition {
  versions: {
    extension: string;
    format: PresentAtVersion;
    content: PresentAtVersion;
  };
  optionShapes: readonly OptionShape[];
  capabilities: readonly CapabilityDescriptor[];
  dynamicReferences: readonly DynamicReferenceDescriptor[];
}

/** 约定与实测表面之间的可机读差异。 */
export interface CapabilityDiagnostic {
  code:
    | "MISSING_RUNTIME_IMPLEMENTATION"
    | "UNDECLARED_RUNTIME_IMPLEMENTATION"
    | "DECLARED_GLOBAL_UNOBSERVED"
    | "OBSERVED_GLOBAL_UNDECLARED"
    | "INVALID_CAPABILITY_DEFINITION";
  severity: DiagnosticSeverity;
  subject: string;
  message: string;
}

/** 为既有消费者保留的约定失败类型（重新导出）。 */
export { WorkflowCapabilityContractError } from "../../infra/runtime/errors.js";

/** 按声明组装出的运行时全局对象及非致命诊断。 */
export interface RuntimeBindingAssembly {
  globals: Readonly<Record<string, unknown>>;
  diagnostics: readonly CapabilityDiagnostic[];
}

/** 组装工作流 VM 上下文所需的项目自有实现。 */
export interface WorkflowRuntimeImplementations {
  agent: unknown;
  parallel: unknown;
  pipeline: unknown;
  workflow: unknown;
  verify: unknown;
  judgePanel: unknown;
  loopUntilDry: unknown;
  completenessCheck: unknown;
  retry: unknown;
  gate: unknown;
  checkpoint: unknown;
  waitForSignal: unknown;
  log: unknown;
  phase: unknown;
  args: unknown;
  cwd: unknown;
  process: unknown;
  budget: unknown;
}

/** 单个能力用于生成参考的精确静态投影。 */
export interface StaticCapabilityFact {
  id: string;
  label: string;
  classification: CapabilityClassification;
  support: CapabilitySupport;
  signature: string | null;
  options: OptionShape | null;
  constraints: readonly string[];
  reference: string | null;
  dynamicReference: DynamicReferenceDescriptor | null;
}

/** 供漂移诊断使用的运行时实现或观察到的全局对象。 */
export interface AlignmentEvidence {
  suppliedImplementations?: Readonly<Record<string, unknown>>;
  observedProjectGlobals?: readonly string[];
}

/** 已校验能力约定：附带运行时组装、发布与对齐投影。 */
export interface WorkflowCapabilityContract {
  readonly definition: WorkflowCapabilityDefinition;
  assembleRuntimeBindings(implementations: Readonly<Record<string, unknown>>): RuntimeBindingAssembly;
  projectStaticReferenceFacts(): readonly StaticCapabilityFact[];
  diagnoseAlignment(evidence: AlignmentEvidence): readonly CapabilityDiagnostic[];
  /**
   * 宿主必须代 worker 执行的入口名（transport === RPC），由契约直接派生。
   * 宿主派发表据此构建，不再手抄名单：声明与派发不可能漂移。
   */
  readonly rpcDispatchNames: readonly string[];
}

/**
 * 权威带版本清单——数据在 `./definition.js`，此处仅再导出，使契约消费者
 * 与 `WORKFLOW_CAPABILITY_CONTRACT` 从同一处取用。
 */
import { WORKFLOW_CAPABILITY_DEFINITION } from "./definition.js";
export { WORKFLOW_CAPABILITY_DEFINITION };

/** 校验并冻结定义，当身份或引用冲突时抛出带诊断的异常。 */
export function defineWorkflowCapabilityContract(definition: WorkflowCapabilityDefinition): WorkflowCapabilityContract {
  deepFreeze(definition);
  const definitionDiagnostics = validateDefinition(definition);
  if (definitionDiagnostics.length > 0) {
    throw new WorkflowCapabilityContractError("workflow 能力定义无效，请查看随附诊断详情", definitionDiagnostics);
  }

  const optionShapes = new Map(definition.optionShapes.map((shape) => [shape.id, shape]));
  const dynamicReferences = new Map(definition.dynamicReferences.map((reference) => [reference.id, reference]));
  const bindings = definition.capabilities.flatMap((capability) =>
    capability.runtimeBinding ? [{ ...capability.runtimeBinding }] : [],
  );
  // 宿主 RPC 派发表：从声明的 transport 派生，顺序即声明顺序（稳定）。
  const rpcDispatchNames = bindings
    .filter((binding) => binding.transport === RuntimeTransport.RPC)
    .map((binding) => binding.global);
  const implementations = new Set(bindings.map((binding) => binding.implementation));
  const globals = new Set(bindings.map((binding) => binding.global));

  const diagnoseAlignment = (evidence: AlignmentEvidence): readonly CapabilityDiagnostic[] => {
    const diagnostics: CapabilityDiagnostic[] = [];
    if (evidence.suppliedImplementations) {
      for (const binding of bindings) {
        if (
          !Object.hasOwn(evidence.suppliedImplementations, binding.implementation) ||
          (evidence.suppliedImplementations[binding.implementation] === undefined && !binding.allowsUndefined)
        ) {
          diagnostics.push({
            code: "MISSING_RUNTIME_IMPLEMENTATION",
            severity: DiagnosticSeverity.ERROR,
            subject: binding.implementation,
            message: `Declared workflow global "${binding.global}" has no supplied implementation "${binding.implementation}".`,
          });
        }
      }
      for (const name of Object.keys(evidence.suppliedImplementations)) {
        if (!implementations.has(name)) {
          diagnostics.push({
            code: "UNDECLARED_RUNTIME_IMPLEMENTATION",
            severity: DiagnosticSeverity.WARNING,
            subject: name,
            message: `Supplied runtime implementation "${name}" is undeclared and was ignored.`,
          });
        }
      }
    }
    if (evidence.observedProjectGlobals) {
      const observed = new Set(evidence.observedProjectGlobals);
      for (const name of globals) {
        if (!observed.has(name)) {
          diagnostics.push({
            code: "DECLARED_GLOBAL_UNOBSERVED",
            severity: DiagnosticSeverity.ERROR,
            subject: name,
            message: `Declared workflow global "${name}" was not observed in the assembled context.`,
          });
        }
      }
      for (const name of observed) {
        if (!globals.has(name)) {
          diagnostics.push({
            code: "OBSERVED_GLOBAL_UNDECLARED",
            severity: DiagnosticSeverity.ERROR,
            subject: name,
            message: `Observed project-owned workflow global "${name}" is undeclared.`,
          });
        }
      }
    }
    return diagnostics;
  };

  return {
    definition,
    assembleRuntimeBindings(supplied) {
      const diagnostics = diagnoseAlignment({ suppliedImplementations: supplied });
      const missing = diagnostics.filter((diagnostic) => diagnostic.code === "MISSING_RUNTIME_IMPLEMENTATION");
      if (missing.length > 0) {
        throw new WorkflowCapabilityContractError(
          `missing declared runtime implementation: ${missing.map((diagnostic) => diagnostic.subject).join(", ")}`,
          diagnostics,
        );
      }
      const assembled: Record<string, unknown> = {};
      for (const binding of bindings) assembled[binding.global] = supplied[binding.implementation];
      return { globals: assembled, diagnostics };
    },
    projectStaticReferenceFacts() {
      return definition.capabilities
        .filter((capability) => capability.staticReference !== null)
        .map((capability) => ({
          id: capability.id,
          label: capability.label,
          classification: capability.classification,
          support: capability.support,
          signature: capability.signature,
          options: capability.optionShape ? (optionShapes.get(capability.optionShape) ?? null) : null,
          constraints: capability.constraints,
          reference: capability.staticReference
            ? `${capability.staticReference.path}#${capability.staticReference.anchor}`
            : null,
          dynamicReference: capability.dynamicReference
            ? (dynamicReferences.get(capability.dynamicReference) ?? null)
            : null,
        }));
    },
    diagnoseAlignment,
    rpcDispatchNames,
  };
}

function validateDefinition(definition: WorkflowCapabilityDefinition): CapabilityDiagnostic[] {
  const diagnostics: CapabilityDiagnostic[] = [];
  const ids = new Set<string>();
  const globals = new Set<string>();
  const runtimeImplementations = new Set<string>();
  const optionShapes = new Set<string>();
  const dynamicReferences = new Set<string>();
  const invalid = (subject: string, message: string) =>
    diagnostics.push({ code: "INVALID_CAPABILITY_DEFINITION", severity: DiagnosticSeverity.ERROR, subject, message });
  for (const shape of definition.optionShapes) {
    if (optionShapes.has(shape.id)) invalid(shape.id, `Duplicate option shape "${shape.id}".`);
    optionShapes.add(shape.id);
  }
  for (const reference of definition.dynamicReferences) {
    if (dynamicReferences.has(reference.id)) invalid(reference.id, `Duplicate dynamic reference "${reference.id}".`);
    dynamicReferences.add(reference.id);
  }
  for (const capability of definition.capabilities) {
    if (ids.has(capability.id)) invalid(capability.id, `Duplicate capability id "${capability.id}".`);
    ids.add(capability.id);
    if (capability.classification === CapabilityClassification.RUNTIME_GLOBAL && !capability.runtimeBinding) {
      invalid(capability.id, "Runtime-global capabilities require a runtime binding.");
    }
    if (capability.runtimeBinding) {
      if (globals.has(capability.runtimeBinding.global)) {
        invalid(capability.runtimeBinding.global, `Duplicate runtime global "${capability.runtimeBinding.global}".`);
      }
      globals.add(capability.runtimeBinding.global);
      if (runtimeImplementations.has(capability.runtimeBinding.implementation)) {
        invalid(
          capability.runtimeBinding.implementation,
          `Duplicate runtime implementation identity "${capability.runtimeBinding.implementation}".`,
        );
      }
      runtimeImplementations.add(capability.runtimeBinding.implementation);
      if (
        capability.classification !== CapabilityClassification.RUNTIME_GLOBAL ||
        capability.origin !== CapabilityOrigin.PROJECT
      ) {
        invalid(capability.id, "Runtime bindings require runtime-global classification and project origin.");
      }
    }
    if (capability.optionShape && !optionShapes.has(capability.optionShape)) {
      invalid(capability.id, `Unknown option shape "${capability.optionShape}".`);
    }
    if (capability.dynamicReference && !dynamicReferences.has(capability.dynamicReference)) {
      invalid(capability.id, `Unknown dynamic reference "${capability.dynamicReference}".`);
    }
  }
  return diagnostics;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/** 已通过校验并安装的工作流能力约定。 */
export const WORKFLOW_CAPABILITY_CONTRACT = defineWorkflowCapabilityContract(WORKFLOW_CAPABILITY_DEFINITION);
