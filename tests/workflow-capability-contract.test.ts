/**
 * 工作流能力契约的验证网——fork 裁剪时被删掉的那套不变式检查（原
 * `tests/workflow-capability-contract.test.ts`，476ac84 删除），按 fork 的
 * 模块布局恢复，并补上「声明 vs 沙箱实测」这条 fork 新增的 transport 约束。
 *
 * 这层测试守的是**契约数据与运行时的对齐**：能力清单、入口身份、组装语义、
 * 静态投影、以及运行期真实注入面。它不启动真实 agent，只有最后一个用例
 * 走一次沙箱（agent 用假实现）。
 *
 * 运行：npm run test:unit
 */
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { runWorkflow } from "../src/workflow/index.js";
import {
  CapabilityClassification,
  CapabilityOrigin,
  CapabilitySupport,
  RuntimeTransport,
  defineWorkflowCapabilityContract,
  WORKFLOW_CAPABILITY_CONTRACT,
  WORKFLOW_CAPABILITY_DEFINITION,
  WorkflowCapabilityContractError,
} from "../src/workflow/contract/contract.js";

/** 契约声明的运行时全局名单（observable 局部名，不含宿主实现名）。 */
const EXPECTED_RUNTIME_GLOBALS = [
  "agent",
  "args",
  "budget",
  "checkpoint",
  "completenessCheck",
  "cwd",
  "gate",
  "judgePanel",
  "log",
  "loopUntilDry",
  "parallel",
  "phase",
  "pipeline",
  "process",
  "retry",
  "verify",
  "waitForSignal",
  "workflow",
] as const;

/**
 * 宿主必须代 worker 执行的入口：两类——需要宿主能力（agent 等），以及
 * 经同步通道读取宿主实时值的预算查询（本表按入口计，budget 整体为 LOCAL
 * 但内部走 sync RPC；此处只列 transport === RPC 的全局）。顺序即声明顺序。
 */
const EXPECTED_RPC_GLOBALS = [
  "agent",
  "workflow",
  "verify",
  "judgePanel",
  "completenessCheck",
  "checkpoint",
  "waitForSignal",
  "log",
  "phase",
] as const;

const EXPECTED_TOOL_INPUTS = [
  "agentRetries",
  "agentTimeoutMs",
  "args",
  "background",
  "concurrency",
  "costBudget",
  "forceLiveFromCallId",
  "forceLiveFromCheckpointId",
  "maxAgents",
  "name",
  "resumeFromRunId",
  "resumeMode",
  "script",
  "tokenBudget",
] as const;

function implementations(): Record<string, unknown> {
  return Object.fromEntries(EXPECTED_RUNTIME_GLOBALS.map((name) => [name, { name }]));
}

test("capability definition inventories the settled runtime and invocation contract", () => {
  const runtimeGlobals = WORKFLOW_CAPABILITY_DEFINITION.capabilities
    .filter((capability) => capability.classification === CapabilityClassification.RUNTIME_GLOBAL)
    .map((capability) => capability.runtimeBinding?.global)
    .sort();
  const toolInputs = WORKFLOW_CAPABILITY_DEFINITION.capabilities
    .filter((capability) => capability.classification === CapabilityClassification.WORKFLOW_TOOL_INPUT)
    .map((capability) => capability.label)
    .sort();

  assert.deepEqual(runtimeGlobals, [...EXPECTED_RUNTIME_GLOBALS]);
  assert.deepEqual(toolInputs, [...EXPECTED_TOOL_INPUTS]);
  assert.deepEqual(WORKFLOW_CAPABILITY_DEFINITION.optionShapes.map((shape) => shape.id).sort(), [
    "agent-options",
    "checkpoint-options",
    "gate-options",
    "judge-panel-options",
    "loop-until-dry-options",
    "phase-options",
    "retry-options",
    "verify-options",
  ]);
  // 兼容层已清零：console 桩与整脚本 markdown 围栏剥离均已移除，
  // 契约中不应再出现任何 COMPATIBILITY 级能力。
  assert.ok(
    !WORKFLOW_CAPABILITY_DEFINITION.capabilities.some(
      (capability) => capability.support === CapabilitySupport.COMPATIBILITY,
    ),
  );
  assert.ok(
    WORKFLOW_CAPABILITY_DEFINITION.capabilities.some((capability) => capability.origin === CapabilityOrigin.VM_REALM),
  );
  assert.deepEqual(
    WORKFLOW_CAPABILITY_DEFINITION.dynamicReferences.map(({ id, owner, items }) => ({ id, owner, items })),
    [
      { id: "model-routes", owner: "model-tier-config", items: undefined },
      { id: "agent-types", owner: "agent-registry", items: undefined },
    ],
  );
  assert.equal(WORKFLOW_CAPABILITY_DEFINITION.versions.format.kind, "present-at");
  assert.equal(WORKFLOW_CAPABILITY_DEFINITION.versions.content.kind, "present-at");
});

test("runtime transport splits host-dispatched entries from worker-local ones", () => {
  // 每个 runtime global 都必须显式声明投递方式：缺失会被 definition 校验拦下
  // （默认 LOCAL 只是类型兜底，声明仍应显式）。
  for (const capability of WORKFLOW_CAPABILITY_DEFINITION.capabilities) {
    if (capability.classification !== CapabilityClassification.RUNTIME_GLOBAL) continue;
    assert.ok(
      capability.runtimeBinding?.transport === RuntimeTransport.RPC ||
        capability.runtimeBinding?.transport === RuntimeTransport.LOCAL,
      `${capability.label} must declare a transport`,
    );
  }
  // 宿主派发表是契约派生的，不是手抄名单：顺序即声明顺序。
  assert.deepEqual(WORKFLOW_CAPABILITY_CONTRACT.rpcDispatchNames, [...EXPECTED_RPC_GLOBALS]);
});

test("tool-input contract records configured omission defaults and soft budget accounting", () => {
  const agentTimeoutMs = WORKFLOW_CAPABILITY_DEFINITION.capabilities.find(
    ({ id }) => id === "workflow.tool-input.agentTimeoutMs",
  );
  const tokenBudget = WORKFLOW_CAPABILITY_DEFINITION.capabilities.find(
    ({ id }) => id === "workflow.tool-input.tokenBudget",
  );

  assert.equal(agentTimeoutMs?.signature, "agentTimeoutMs?: number = configured default or unbounded");
  assert.equal(tokenBudget?.signature, "tokenBudget?: number = configured default or unlimited");
  assert.deepEqual(tokenBudget?.constraints, ["soft maxTokens pre-call gate (tokenUsage.total); in-flight work may overrun"]);
  const costBudget = WORKFLOW_CAPABILITY_DEFINITION.capabilities.find(
    ({ id }) => id === "workflow.tool-input.costBudget",
  );
  assert.equal(costBudget?.signature, "costBudget?: number = unlimited");
  assert.deepEqual(costBudget?.constraints, [
    "soft run-level cost pre-call gate (tokenUsage.cost); same overrun semantics as tokenBudget; exhausted throws COST_BUDGET_EXHAUSTED",
  ]);
});

test("contract data is immutable after validation", () => {
  const firstCapability = WORKFLOW_CAPABILITY_DEFINITION.capabilities[0];
  assert.throws(() => Object.assign(firstCapability, { label: "mutated" }), TypeError);
  assert.equal(WORKFLOW_CAPABILITY_DEFINITION.capabilities[0]?.label, "agent");
});

test("contract rejects malformed runtime and registry definitions", () => {
  const missingBinding = {
    ...WORKFLOW_CAPABILITY_DEFINITION,
    capabilities: WORKFLOW_CAPABILITY_DEFINITION.capabilities.map((capability, index) =>
      index === 0 ? { ...capability, runtimeBinding: null } : capability,
    ),
  };
  assert.throws(
    () => defineWorkflowCapabilityContract(missingBinding),
    (error: unknown) =>
      error instanceof WorkflowCapabilityContractError &&
      error.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "INVALID_CAPABILITY_DEFINITION" &&
          diagnostic.message === "Runtime-global capabilities require a runtime binding.",
      ),
  );

  const [firstOptionShape] = WORKFLOW_CAPABILITY_DEFINITION.optionShapes;
  const [firstDynamicReference] = WORKFLOW_CAPABILITY_DEFINITION.dynamicReferences;
  assert.ok(firstOptionShape);
  assert.ok(firstDynamicReference);
  const duplicateRegistries = {
    ...WORKFLOW_CAPABILITY_DEFINITION,
    optionShapes: [...WORKFLOW_CAPABILITY_DEFINITION.optionShapes, firstOptionShape],
    dynamicReferences: [...WORKFLOW_CAPABILITY_DEFINITION.dynamicReferences, firstDynamicReference],
  };
  assert.throws(
    () => defineWorkflowCapabilityContract(duplicateRegistries),
    (error: unknown) =>
      error instanceof WorkflowCapabilityContractError &&
      error.diagnostics.filter((diagnostic) => diagnostic.code === "INVALID_CAPABILITY_DEFINITION").length === 2,
  );

  const duplicateImplementationIdentity = {
    ...WORKFLOW_CAPABILITY_DEFINITION,
    capabilities: WORKFLOW_CAPABILITY_DEFINITION.capabilities.map((capability, index) =>
      index === 1 && capability.runtimeBinding
        ? {
            ...capability,
            runtimeBinding: {
              ...capability.runtimeBinding,
              implementation: WORKFLOW_CAPABILITY_DEFINITION.capabilities[0]?.runtimeBinding?.implementation ?? "agent",
            },
          }
        : capability,
    ),
  };
  assert.throws(
    () => defineWorkflowCapabilityContract(duplicateImplementationIdentity),
    (error: unknown) =>
      error instanceof WorkflowCapabilityContractError &&
      error.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "INVALID_CAPABILITY_DEFINITION" &&
          diagnostic.subject === "agent" &&
          diagnostic.message === 'Duplicate runtime implementation identity "agent".',
      ),
  );
});

test("runtime assembly preserves declared implementation identity", () => {
  const supplied = implementations();
  const assembled = WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(supplied);

  assert.deepEqual(Object.keys(assembled.globals).sort(), [...EXPECTED_RUNTIME_GLOBALS]);
  assert.deepEqual(assembled.diagnostics, []);
  for (const name of EXPECTED_RUNTIME_GLOBALS) assert.equal(assembled.globals[name], supplied[name]);
});

test("static reference projection keeps live catalogue values out of contract data", () => {
  const facts = WORKFLOW_CAPABILITY_CONTRACT.projectStaticReferenceFacts();
  const modelRoutes = facts.find((fact) => fact.id === "workflow.dynamic.model-routes");
  const agent = facts.find((fact) => fact.id === "workflow.runtime.agent");

  assert.deepEqual(modelRoutes?.dynamicReference, {
    id: "model-routes",
    owner: "model-tier-config",
    itemShape: "{ name: string; description?: string }",
    connection: "loadModelTierConfig",
  });
  assert.equal(Object.hasOwn(modelRoutes?.dynamicReference ?? {}, "items"), false);
  assert.equal(agent?.options?.id, "agent-options");
  assert.deepEqual(
    agent?.options?.options
      .filter(({ dynamicReference }) => dynamicReference === "model-routes")
      .map(({ name }) => name),
    ["tier"],
  );
  assert.match(agent?.reference ?? "", /capability-details\.md#agent$/);
});

test("alignment diagnostics compare declared and observed project globals", () => {
  assert.deepEqual(
    WORKFLOW_CAPABILITY_CONTRACT.diagnoseAlignment({
      observedProjectGlobals: [...EXPECTED_RUNTIME_GLOBALS.filter((name) => name !== "agent"), "accidental"],
    }),
    [
      {
        code: "DECLARED_GLOBAL_UNOBSERVED",
        severity: "error",
        subject: "agent",
        message: 'Declared workflow global "agent" was not observed in the assembled context.',
      },
      {
        code: "OBSERVED_GLOBAL_UNDECLARED",
        severity: "error",
        subject: "accidental",
        message: 'Observed project-owned workflow global "accidental" is undeclared.',
      },
    ],
  );
});

test("runtime assembly refuses a missing implementation with a precise diagnostic", () => {
  const supplied = implementations();
  delete supplied.agent;

  assert.throws(
    () => WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(supplied),
    (error: unknown) => {
      assert.ok(error instanceof WorkflowCapabilityContractError);
      assert.match(error.message, /missing declared runtime implementation: agent/);
      assert.deepEqual(error.diagnostics, [
        {
          code: "MISSING_RUNTIME_IMPLEMENTATION",
          severity: "error",
          subject: "agent",
          message: 'Declared workflow global "agent" has no supplied implementation "agent".',
        },
      ]);
      return true;
    },
  );
});

test("runtime assembly treats an undefined required implementation as missing", () => {
  const supplied = implementations();
  supplied.agent = undefined;

  assert.throws(
    () => WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(supplied),
    (error: unknown) => error instanceof WorkflowCapabilityContractError,
  );
});

test("runtime assembly preserves undefined for the optional args runtime value", () => {
  const supplied = implementations();
  supplied.args = undefined;

  const assembled = WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(supplied);

  assert.equal(Object.hasOwn(assembled.globals, "args"), true);
  assert.equal(assembled.globals.args, undefined);
  assert.deepEqual(assembled.diagnostics, []);
});

test("runtime assembly reports and ignores an undeclared implementation", () => {
  const supplied = { ...implementations(), accidental: { secret: true } };
  const assembled = WORKFLOW_CAPABILITY_CONTRACT.assembleRuntimeBindings(supplied);

  assert.equal(Object.hasOwn(assembled.globals, "accidental"), false);
  assert.deepEqual(assembled.diagnostics, [
    {
      code: "UNDECLARED_RUNTIME_IMPLEMENTATION",
      severity: "warning",
      subject: "accidental",
      message: 'Supplied runtime implementation "accidental" is undeclared and was ignored.',
    },
  ]);
});

test("runWorkflow exposes exactly the declared project-owned globals", async () => {
  // 端到端：沙箱里真实看得见的项目全局必须与契约声明逐字相等。worker 会主动
  // 回报实测面，宿主用 diagnoseAlignment 对差——本用例把这条链路与声明对齐
  // 一起钉住：新增沙箱全局却忘了登记，或声明了却从未注入，都会在这里红。
  const warnings: string[] = [];
  const result = await runWorkflow<{
    allGlobals: string[];
    substratePresent: boolean;
    agentResult: string;
    processMatchesCwd: boolean;
    budgetWorks: boolean;
  }>(
    `export const meta = { name: 'observe_contract', description: 'observe project globals' }
return {
  allGlobals: Object.getOwnPropertyNames(globalThis).sort(),
  substratePresent: typeof Array === 'function',
  agentResult: await agent('proof', { label: 'proof' }),
  processMatchesCwd: process.cwd() === cwd,
  budgetWorks: budget.total === null && budget.spent() > 0 && budget.remaining() === Infinity,
}`,
    {
      args: [...EXPECTED_RUNTIME_GLOBALS],
      cwd: "/contract-cwd",
      agent: {
        async run() {
          return "ok";
        },
      },
      persistLogs: false,
      onLog: (message) => warnings.push(message),
    },
  );

  const rawVmRealmGlobals: unknown = new vm.Script("Object.getOwnPropertyNames(globalThis)").runInContext(
    vm.createContext({}),
  );
  assert.ok(Array.isArray(rawVmRealmGlobals));
  const vmRealmGlobals = new Set(rawVmRealmGlobals.filter((name): name is string => typeof name === "string"));
  const observedProjectGlobals = result.result.allGlobals.filter(
    (name) => !vmRealmGlobals.has(name),
  );

  assert.deepEqual(observedProjectGlobals, [...EXPECTED_RUNTIME_GLOBALS]);
  // 声明与实测一致时不得产生对齐诊断（否则运行期会持续刷告警）。
  assert.deepEqual(
    warnings.filter((line) => line.includes("DECLARED_GLOBAL_UNOBSERVED") || line.includes("OBSERVED_GLOBAL_UNDECLARED")),
    [],
  );
  assert.equal(result.result.substratePresent, true);
  assert.equal(result.result.agentResult, "ok");
  assert.equal(result.result.processMatchesCwd, true);
  assert.equal(result.result.budgetWorks, true);
});
