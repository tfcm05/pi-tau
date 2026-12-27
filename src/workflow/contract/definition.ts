/**
 * 工作流能力清单的权威数据——"有什么能力、约束是什么"。
 *
 * 从 `contract.ts` 拆出来的理由：那里原是一个 849 行文件，其中 519 行是本文件这样的
 * 纯数据字面量（一个 335 行的 `capabilities` 数组 + 八个 option 形状 + 定义对象）。
 * 契约机制（类型、校验、冻结、对齐诊断）与清单数据是两件事，改数据的提交不该
 * 在机制代码里穿行，读机制的人也不该翻过 500 行字面量。
 *
 * 方向始终是单向的：本文件只依赖 `./capabilities.js` 的分类学与 `./contract.js`
 * 的类型；`contract.ts` 只消费本文件导出的 `WORKFLOW_CAPABILITY_DEFINITION`，
 * 不反向引用任何私有 helper。把 helper 挪进本文件就会造出循环。
 */
import packageJson from "../../../package.json" with { type: "json" };
import {
  CapabilityClassification,
  CapabilityOrigin,
  CapabilitySupport,
  DiscoveryPlacement,
  RuntimeTransport,
} from "./capabilities.js";
import type {
  CapabilityDescriptor,
  OptionDescriptor,
  OptionShape,
  PresentAtVersion,
  WorkflowCapabilityDefinition,
} from "./contract.js";

const REFERENCE_PATH = "src/workflow/skills/workflow-authoring/references/capability-details.md";
const PRESENT_AT: PresentAtVersion = { kind: "present-at", version: packageJson.version };
const noOptions = [] as const;

const option = (
  name: string,
  type: string,
  optional: boolean,
  defaultValue: string | null = null,
  constraints: readonly string[] = noOptions,
  dynamicReference: OptionDescriptor["dynamicReference"] = null,
): OptionDescriptor => ({ name, type, optional, default: defaultValue, constraints, dynamicReference });

const AGENT_OPTIONS: OptionShape = {
  id: "agent-options",
  options: [
    option("label", "string", true, "derived from phase and call count"),
    option("userId", "string", true, "the agentType's userId, else none", [
      "provider-level per-user cache/throttle isolation; overrides the agentType frontmatter userId",
      "must match [a-zA-Z0-9\\-_]+ (≤ 512 chars); never pass PII",
    ]),
    option("phase", "string", true, "the current phase"),
    option("schema", "plain JSON Schema", true),
    option("model", "string", true, null, ["highest-priority exact model selector"]),
    option("thinking", '"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"', true, null, [
      "call-site value overrides agentType thinking; selected model suffix takes precedence; invalid values fail before dispatch",
    ]),
    option("tier", "string", true, null, ["configured route name"], "model-routes"),
    option("isolation", '"worktree" | false', true),
    option("sandbox", "boolean", true, "false", [
      "adopts the current-session sandbox policy boundary and mode for this agent call; mode=off falls back to subprocess",
      "call-site decision only; true participates in journal replay identity",
    ]),
    option("keepWorktree", "boolean", true, "true"),
    option("cwd", "string", true, null, [
      "non-empty absolute existing directory; resolved to its real path",
      "coding tools and session cwd use the target directory; settings and AGENTS/skill resources also use it unless explicitly injected by the embedding host",
      "cannot combine with worktree isolation",
    ]),
    option("thread", "string", true, null, ["non-empty name; same-name calls must be sequential"]),
    option("agentType", "string", true, null, [
      "must name a type in the run's agent registry snapshot",
      "unknown, empty, or whitespace-only names throw AGENT_TYPE_NOT_FOUND before dispatch (no silent default tools/model fallback); omit or undefined keeps default tools/model",
    ], "agent-types"),
    option("skills", "string[]", true, null, [
      "call-site allowlist overrides agentType skills; [] means zero skills; omitted keeps agentType (or all loaded skills)",
      "when set (including []), participates in journal replay identity alongside prompt/model/phase/agentType",
    ]),
    option("contextMode", '"focused" | "legacy"', true, '"focused"', [
      "focused does not load host AGENTS.md / APPEND_SYSTEM.md into the subagent; legacy keeps the previous loader behavior; call-site overrides agentType; non-default values participate in journal replay identity",
    ]),
    option("timeoutMs", "number | null", true, "run timeout; null disables"),
    option("retries", "number", true, "run retry count", [
      "call-level values must be a non-negative integer; anything else is rejected with SCRIPT_VALIDATION_ERROR (never silently clamped to 0)",
      "the run-level agentRetries is floored and clamped to 0..3 (it is persisted, so history must stay loadable)",
    ]),
    option("maxCost", "number", true, null, [
      "soft per-agent maxCost gate on this call's committed tokenUsage.cost (same units as the provider)",
      "checked after success and usage commit, before journal; overrun throws COST_BUDGET_EXHAUSTED (fatal); omit = unlimited",
      "when set, participates in journal replay identity",
    ]),
    option("hostGate", 'string | { command: string; timeoutMs?, cwd?, env?, forceOnReplay? }', true, null, [
      "command check after a successful agent result, before journal commit; not the quality helper gate()",
      "string form or { command, timeoutMs?, cwd?, env?, forceOnReplay? }; timeoutMs is milliseconds (omit → 120000); unknown fields fail validation",
      "managed runs require an admitted container tool backend, use the boundary workspace roots, and reject separate gate cwd or env",
      "only standalone runners support an absolute cwd under the run root and a string env overlay with sensitive names rejected",
      "non-zero exit, timeout, buffer overrun, or spawn failure throws HOST_GATE_FAILED (fatal; does not retry the agent)",
      "empty or whitespace-only command fails validation before dispatch; omit to skip",
      "replay skips the command by default; forceOnReplay requires an authorized live rerun in managed execution; command and explicit options participate in replay identity",
    ]),
  ],
};
const PHASE_OPTIONS: OptionShape = {
  id: "phase-options",
  options: [option("budget", "number", true, null, ["positive soft pre-call token gate"])],
};
const VERIFY_OPTIONS: OptionShape = {
  id: "verify-options",
  options: [
    option("reviewers", "number", true, "2", ["default only when omitted/undefined; a provided value (including null) must be a finite integer ≥ 1, otherwise a TypeError is thrown"]),
    option("threshold", "number", true, "0.5"),
    option("lens", "string | string[]", true),
  ],
};
const JUDGE_PANEL_OPTIONS: OptionShape = {
  id: "judge-panel-options",
  options: [
    option("judges", "number", true, "3", ["default only when omitted/undefined; a provided value (including null) must be a finite integer ≥ 1, otherwise a TypeError is thrown"]),
    option("rubric", "string", true, '"overall quality and correctness"'),
  ],
};
const LOOP_UNTIL_DRY_OPTIONS: OptionShape = {
  id: "loop-until-dry-options",
  options: [
    option("round", "(roundIndex: number) => unknown[] | Promise<unknown[]>", false),
    option("key", "(item: unknown) => string", true, "JSON.stringify"),
    option("consecutiveEmpty", "number", true, "2", [
      "authors should provide a finite integer; values below 1 are set to 1 at runtime",
    ]),
    option("maxRounds", "number", true, "50", ["authors must provide a finite positive integer"]),
  ],
};
/** retry 与 gate 共享的有界 attempts 选项（逐字一致，单一事实源）。 */
const boundedAttempts = (): OptionDescriptor =>
  option("attempts", "number", true, "3", [
    "authors must provide a finite integer; values below 1 are set to 1 at runtime",
  ]);
const RETRY_OPTIONS: OptionShape = {
  id: "retry-options",
  options: [
    boundedAttempts(),
    option("until", "(result: unknown) => boolean", true, "accepts the first result when omitted", [
      "must be synchronous; use gate for async validation",
    ]),
  ],
};
const GATE_OPTIONS: OptionShape = {
  id: "gate-options",
  options: [boundedAttempts()],
};

interface RuntimeDescriptorOptions {
  signature?: string;
  discovery?: DiscoveryPlacement;
  support?: CapabilitySupport;
  optionShape?: OptionShape["id"];
  constraints?: readonly string[];
  evidence?: readonly string[];
  allowsUndefined?: true;
  transport?: RuntimeTransport;
}

const runtimeGlobal = (name: string, options: RuntimeDescriptorOptions = {}): CapabilityDescriptor => ({
  id: `workflow.runtime.${name}`,
  label: name,
  classification: CapabilityClassification.RUNTIME_GLOBAL,
  support: options.support ?? CapabilitySupport.SUPPORTED,
  discovery: options.discovery ?? DiscoveryPlacement.COMPACT_GUIDANCE,
  origin: CapabilityOrigin.PROJECT,
  lifecycle: PRESENT_AT,
  signature: options.signature ?? name,
  optionShape: options.optionShape ?? null,
  constraints: options.constraints ?? noOptions,
  enforcementOwner: "runWorkflow context assembly",
  runtimeBinding: {
    global: name,
    implementation: name,
    transport: options.transport ?? RuntimeTransport.LOCAL,
    ...(options.allowsUndefined ? { allowsUndefined: true as const } : {}),
  },
  behaviorEvidence: options.evidence ?? ["tests/unit/workflow/workflow-runtime-globals.test.ts"],
  staticReference: { path: REFERENCE_PATH, anchor: name.toLowerCase() },
  dynamicReference: null,
});

const toolInput = (
  name: string,
  signature: string,
  constraints: readonly string[] = noOptions,
): CapabilityDescriptor => ({
  id: `workflow.tool-input.${name}`,
  label: name,
  classification: CapabilityClassification.WORKFLOW_TOOL_INPUT,
  support: CapabilitySupport.SUPPORTED,
  discovery: DiscoveryPlacement.COMPACT_GUIDANCE,
  origin: CapabilityOrigin.TOOL_ADAPTER,
  lifecycle: PRESENT_AT,
  signature,
  optionShape: null,
  constraints,
  enforcementOwner: "workflowToolSchema and createWorkflowTool",
  runtimeBinding: null,
  behaviorEvidence: ["tests/unit/workflow/workflow-tool.test.ts"],
  staticReference: { path: REFERENCE_PATH, anchor: `tool-input-${name.toLowerCase()}` },
  dynamicReference: null,
});

const capabilities: readonly CapabilityDescriptor[] = [
  runtimeGlobal("agent", {
    transport: RuntimeTransport.RPC,
    signature: "agent(prompt, options?) => Promise<string | structured value | null>",
    optionShape: "agent-options",
    constraints: [
      "a call throws when execution fails, unless an eligible retry is admitted; an explicit per-agent stop parks the local call rather than skipping it",
      "schema noncompliance after bounded structured-output repair fails the call without agent retries",
      "per-agent retries override invocation retries; call-level values are validated, run-level values are floored and clamped to 0..3",
      "in managed runs, neither a retry budget nor a recorded session authorizes repeating a possibly started attempt",
      "managed recovery reuses a verified prefix or proven completed peers in a synchronous batch; a miss does not authorize repeating external work",
      "a named thread retains its full Pi transcript and session identity only within one uninterrupted workflow invocation",
      "threaded calls are live-execution replay barriers; their checkpoints cannot substitute for the session history",
      "same-thread calls must be sequential; threads cannot use worktree isolation",
      "a named thread's canonical cwd is fixed by its first call; a later call using that name with a different cwd fails validation instead of reusing the prior transcript",
      "an explicit cwd must be a non-empty absolute existing directory; its real path determines coding tools and session cwd; default settings and AGENTS/skill resources follow it while embedding-host dependency overrides remain authoritative; it participates in replay identity and cannot combine with worktree isolation",
      "selector priority is explicit model > agentType model > tier > phase model > metadata model > implicit medium > session default",
      "an explicit model, agentType model, tier, or phase model that resolves to an unavailable model throws MODEL_NOT_FOUND naming the source (e.g. the tier and what it resolved to) instead of falling back",
      "an agentType that is absent from the run's registry snapshot, or is empty/whitespace-only, throws AGENT_TYPE_NOT_FOUND before dispatch (and before capacity/budget gates); it does not fall back to default tools/model; omit or undefined keeps the default",
      "only the implicit default medium tier (no explicit model, tier, agentType, or phase model requested) degrades to the session default when unavailable, logging a one-time run-visible warning instead of throwing",
      "requested worktree isolation fails closed before agent execution if git cannot create the worktree; it never falls back to the shared checkout",
      "isolation: false opts out of an agentType worktree default",
      "keepWorktree defaults true (worktree kept for merge); false deletes after the call",
      "each live execution creates a uniquely owned worktree; retries or reattach never reuse or overwrite a retained worktree",
      "call-site skills (including []) participate in journal replay identity; agentType skills participate via the resolved definition key",
      "contextMode defaults to focused; legacy (and other non-default values) participate in journal replay identity",
      "hostGate is a command check (not gate()); managed runs require an authorized container backend and never execute it as part of replay",
      "maxCost is a soft per-call cost gate checked after usage commit (before journal); overrun throws COST_BUDGET_EXHAUSTED; when set, participates in journal replay identity",
      "use parallelSettled for optional work without named phases; do not use null to infer that an agent failed",
    ],
    evidence: ["tests/unit/workflow/workflow-manager-defaults.test.ts", "tests/unit/workflow/shared-store.test.ts", "tests/unit/workflow/structured-output.test.ts", "tests/unit/workflow/context-mode-and-skills.test.ts", "tests/unit/workflow/agenttype-fail-closed.test.ts", "tests/unit/workflow/host-gate-and-cost-budget.test.ts"],
  }),
  runtimeGlobal("parallel", {
    signature: "parallel(thunks) => Promise<Array<unknown>>",
    constraints: [
      "requires functions rather than promises",
      "result order matches input order",
      "fail-fast: the first rejection stops new dispatch, cancels siblings, waits for them to settle, then throws the original failure",
      "failures are never converted to null — a null element is always a real value returned by the agent",
      "use parallelSettled when partial failure is acceptable",
    ],
  }),
  runtimeGlobal("parallelSettled", {
    signature: "parallelSettled(thunks) => Promise<Array<{ok:true,value} | {ok:false,error}>>",
    constraints: [
      "requires functions rather than promises",
      "result order matches input order",
      "collects per-call failures (agent exhausted, empty output, host gate, script business errors)",
      "never collects runtime-level conditions: abort/pause, ownership loss, persistence failure, budget exhaustion, runtime fatal — these always throw",
    ],
  }),
  runtimeGlobal("pipeline", {
    signature: "pipeline(items, ...stages) => Promise<Array<unknown | null>>",
    constraints: [
      "items run concurrently while stages per item run sequentially",
      "each stage receives previousValue, originalItem, and zero-based index",
      "a null stage result is passed to the next stage; authors must guard missing coverage explicitly",
      "a stage that throws rejects the whole pipeline (fail-fast); use parallelSettled for partial-failure workflows",
    ],
  }),
  runtimeGlobal("workflow", {
    transport: RuntimeTransport.RPC,
    signature: "workflow(savedNameOrScript, childArgs?) => Promise<unknown>",
    constraints: [
      "only one level of nesting allowed",
      "shares limiters, counters, token accounting, and the shared store",
      "a saved name from loadSavedWorkflow wins; otherwise a script body containing a newline or the text export const meta runs inline",
      "an unknown name throws; built-in pattern names are not resolved inside workflow()",
      "nested frames can replay their own matching entries when the parent prefix allows it; managed runs reject unpinned nested definitions",
    ],
    evidence: ["tests/unit/workflow/workflow-saved.test.ts", "tests/unit/workflow/shared-store.test.ts", "tests/unit/workflow/workflow-value.test.ts"],
  }),
  runtimeGlobal("verify", {
    transport: RuntimeTransport.RPC,
    signature:
      "verify(item: unknown, options?: { reviewers?: number; threshold?: number; lens?: string | string[] }) => Promise<{ real: boolean; realCount: number; total: number; votes: Array<{ real: boolean; reason?: string }> }>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "verify-options",
    constraints: [
      "external abort takes priority over capacity precheck; reviewers do not start",
      "each reviewer counts as 1 logical agent call (default 2); the full review fan-out is prechecked before starting",
      "agent execution retries do not occupy extra slots",
      "failed reviews do not count; successful votes form the denominator of realCount / total",
      "threshold comparison is inclusive (≥); real is false when no review succeeds",
      "multiple lenses rotate across reviewers",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("judgePanel", {
    transport: RuntimeTransport.RPC,
    signature:
      "judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> }>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "judge-panel-options",
    constraints: [
      "external abort takes priority over capacity precheck; judges do not start",
      "consumes valid attempts × judges slots (dense inputs attempts.length × judges; default judges 3); the full normalized fan-out is prechecked before starting",
      "sparse holes in attempts are absent candidates and occupy no slots; valid candidates keep their original input index",
      "agent execution retries do not occupy extra slots",
      "failed judgments do not count; each candidate's score averages only successful judgments",
      "a candidate with no successful judgments scores 0",
      "the highest average score wins, with the stable input index as tiebreaker; an empty candidate list is rejected instead of resolving to undefined",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("loopUntilDry", {
    signature:
      "loopUntilDry(options: { round: (roundIndex: number) => unknown[] | Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "loop-until-dry-options",
    constraints: [
      "roundIndex is zero-based; null, non-array, or duplicate-only round results count as empty",
      "the helper can return accumulated items on token or agent limits, but cannot clear run-level failures or satisfy a failed named phase",
      "the returned array does not report the termination source (no new findings, maxRounds, or capacity exhaustion)",
      "authors must preserve failed-round identity and the real termination status outside helper functions",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("completenessCheck", {
    transport: RuntimeTransport.RPC,
    signature:
      "completenessCheck(taskArgs: unknown, results: unknown) => Promise<{ complete: boolean; missing?: string[] } | null>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    constraints: [
      "external abort takes priority over capacity precheck; review does not start",
      "consumes 1 logical agent call; capacity is prechecked before starting",
      "agent execution retries do not occupy extra slots",
      "only the first 4,000 characters of the serialized result evidence are sent to the reviewer",
      "missing is optional; an unavailable individual review produces null; run-level failures propagate",
      "large evidence sets must be chunked or summarized before relying on advisory conclusions",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("retry", {
    signature:
      "retry(thunk: (attempt: number) => unknown | Promise<unknown>, options?: { attempts?: number; until?: (result: unknown) => boolean }) => Promise<unknown>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "retry-options",
    constraints: [
      "attempt is zero-based; attempts counts total thunk invocations",
      "until must be synchronous; a returned Promise is treated as truthy and the first result is accepted",
      "when until is omitted, the first result is accepted regardless of attempts",
      "stops when until(result) is true; on exhaustion returns only the last result without attempt metadata",
      "when overriding the default, authors must provide a finite attempts cap",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("gate", {
    signature:
      "gate(thunk: (feedback: string | undefined, attempt: number) => unknown | Promise<unknown>, validator: (value: unknown) => { ok: boolean; feedback?: string } | Promise<{ ok: boolean; feedback?: string }>, options?: { attempts?: number }) => Promise<{ ok: boolean; value: unknown; attempts: number }>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "gate-options",
    constraints: [
      "feedback is undefined on the first thunk call, then receives the previous validator's feedback string",
      "thunk's attempt is zero-based, while the returned attempts count is one-based",
      "the value is accepted when validator returns an object with a truthy ok property; bare booleans are not accepted",
      "on exhaustion returns ok false, the last value, and the capped attempts count",
      "when overriding the default, authors must provide a finite attempts cap",
    ],
    evidence: ["tests/unit/workflow/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("log", { transport: RuntimeTransport.RPC, signature: "log(message) => void" }),
  runtimeGlobal("phase", {
    transport: RuntimeTransport.RPC,
    signature: "phase(title, options?) => Promise<void>",
    optionShape: "phase-options",
    constraints: [
      "optional: ungrouped scripts can call agents directly; use await phase(title) for explicit barriers",
      "without named phases the host settles outstanding calls and helpers may return partial votes",
      "declared titles are unique and run in order; failed or outstanding work, including missing review votes, blocks the next phase",
      "phase budget is a soft pre-call gate",
    ],
  }),
  runtimeGlobal("args", { signature: "args: unknown", allowsUndefined: true }),
  runtimeGlobal("cwd", { signature: "cwd: string" }),
  runtimeGlobal("process", { signature: "process: { cwd(): string }" }),
  runtimeGlobal("budget", {
    signature: "budget: { total, spent(), remaining(), costTotal, spentCost(), remainingCost() }",
    constraints: [
      "frozen view over shared soft token and cost accounting",
      "total/spent/remaining track tokenUsage.total; costTotal/spentCost/remainingCost track tokenUsage.cost (same units as the provider)",
      "spend accrues after agents finish, so in-flight work can overshoot",
      "nested workflows share the same accounting",
    ],
  }),
  toolInput("script", "script?: string", ["the raw JavaScript workflow source, required for a new run unless `name` is given"]),
  toolInput("name", "name?: string", [
    "resolves project/user saved workflows first, then matches one of the 2 built-in patterns (deep-research, plan)",
    "mutually exclusive with reattachFromRunId",
  ]),
  toolInput("args", "args?: unknown"),
  toolInput("background", "background?: boolean = true", [
    "background workflows run headless and never ask the user anything",
  ]),
  toolInput("maxAgents", "maxAgents?: number = 1000", [
    "a default, not a hard product cap",
    "counts logical agent calls in the shared run tree, including quality-helper expansion: verify = reviewers, judgePanel = valid attempts × judges (dense inputs attempts.length × judges), completenessCheck = 1",
    "agent execution retries do not occupy extra slots; retry(), gate(), and loopUntilDry() callbacks count by their respective bounded planned invocation counts",
  ]),
  toolInput("concurrency", "concurrency?: number", ["runtime clamps to 1..16"]),
  toolInput("agentRetries", "agentRetries?: number = configured value or 0", ["floored and clamped to 0..3; does not authorize repeating an attempt that may have started"]),
  toolInput("agentTimeoutMs", "agentTimeoutMs?: number = configured default or unbounded"),
  toolInput("tokenBudget", "tokenBudget?: number = configured default or unlimited", [
    "soft maxTokens pre-call gate (tokenUsage.total); in-flight work may overrun",
  ]),
  toolInput("costBudget", "costBudget?: number = unlimited", [
    "soft run-level cost pre-call gate (tokenUsage.cost); same overrun semantics as tokenBudget; exhausted throws COST_BUDGET_EXHAUSTED",
  ]),
  toolInput("reattachFromRunId", "reattachFromRunId?: string", [
    "plain reattachment uses the stored definition; changed scripts or global arguments are rejected",
    "an unchanged run can replay the matching, valid prefix; repeating work that may already have started can require confirmation",
    "always runs in the background",
  ]),
  toolInput("replayPolicy", 'replayPolicy?: "prefix" | "replay-completed" = "prefix"', [
    "applies only together with reattachFromRunId",
    "ordinary prefix replay stops at the first gap; managed recovery can select a verified independent batch automatically",
    "managed runs conservatively use prefix when a closed independent window cannot be proved; replay-completed does not override that requirement",
    "replay checks Store prerequisites; a fingerprint match alone does not prove external state is unchanged",
  ]),
  toolInput("forceLiveFromCallId", "forceLiveFromCallId?: string", [
    "applies only together with reattachFromRunId",
    "deprecated explicit rerun request at a recorded callId, not permission to retry; prefer workflow_control action=recover with callId",
    "the cut and new generation commit together; nested or unproved concurrent scopes can widen to the root",
    "an invalidated result stays in history and cannot regain replay eligibility when the rerun fails",
  ]),
  {
    id: "workflow.script.metadata",
    label: "export const meta",
    classification: CapabilityClassification.SCRIPT_CONTRACT,
    support: CapabilitySupport.SUPPORTED,
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    origin: CapabilityOrigin.PROJECT,
    lifecycle: PRESENT_AT,
    signature:
      "export const meta = { name: string, description: string, phases?: Array<string | { title: string; detail?: string; model?: string }>, model?: string }",
    optionShape: null,
    constraints: [
      "must be the first statement",
      "name and description must be non-empty strings",
      "phases entries may be a non-empty string shorthand or { title } (empty/whitespace title rejected)",
      "metadata must use literal values; expressions such as string concatenation and template interpolation are rejected",
      "the meta declaration is the only legal export because the rest of the body runs inside an async function",
    ],
    enforcementOwner: "parseWorkflowScript",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/workflow-parser.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "metadata" },
    dynamicReference: null,
  },
  {
    id: "workflow.script.return-value",
    label: "workflow return value",
    classification: CapabilityClassification.SCRIPT_CONTRACT,
    support: CapabilitySupport.SUPPORTED,
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    origin: CapabilityOrigin.PROJECT,
    lifecycle: PRESENT_AT,
    signature: "return JSON-serializable data",
    optionShape: null,
    constraints: ["do not return functions, Promises, cyclic objects, BigInts, or runtime handles"],
    enforcementOwner: "workflow tool result boundary",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/workflow-parser.test.ts", "tests/unit/workflow/workflow-tool.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "return-value" },
    dynamicReference: null,
  },
  {
    id: "workflow.script.determinism",
    label: "deterministic script execution",
    classification: CapabilityClassification.SCRIPT_CONTRACT,
    support: CapabilitySupport.SUPPORTED,
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    origin: CapabilityOrigin.PROJECT,
    lifecycle: PRESENT_AT,
    signature: null,
    optionShape: null,
    constraints: [
      "Date.now(), Math.random(), and parameterless new Date() are unavailable",
      "timestamps and randomness are passed in via args",
    ],
    enforcementOwner: "parseWorkflowScript and VM determinism prelude",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/workflow-parser.test.ts", "tests/unit/workflow/workflow-runtime-globals.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "determinism" },
    dynamicReference: null,
  },
  {
    id: "workflow.vm.realm-substrate",
    label: "VM realm JavaScript substrate",
    classification: CapabilityClassification.INTERNAL_SUBSTRATE,
    support: CapabilitySupport.INTERNAL,
    discovery: DiscoveryPlacement.NONE,
    origin: CapabilityOrigin.VM_REALM,
    lifecycle: PRESENT_AT,
    signature: null,
    optionShape: null,
    constraints: ["globals that depend on the Node version are not project-owned workflow APIs", "the VM realm runs inside a dedicated worker_threads Worker (RPC over postMessage / SharedArrayBuffer+Atomics), with sync execution capped at 1000ms and Worker resourceLimits; this keeps the orchestrator deterministic and contains runaway sync work—it is not OS process isolation or a security sandbox (agent() still reaches host tools)"],
    enforcementOwner: "node:vm",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/workflow-capability-contract.test.ts", "tests/unit/workflow/workflow-manager-concurrency.test.ts"],
    staticReference: null,
    dynamicReference: null,
  },
  {
    id: "workflow.dynamic.model-routes",
    label: "model routes",
    classification: CapabilityClassification.DYNAMIC_REFERENCE,
    support: CapabilitySupport.SUPPORTED,
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    origin: CapabilityOrigin.LIVE_CONFIGURATION,
    lifecycle: PRESENT_AT,
    signature: null,
    optionShape: null,
    constraints: ["live values must not be copied into static contract data"],
    enforcementOwner: "model-tier-config",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/workflows-models-command.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "model-routes" },
    dynamicReference: "model-routes",
  },
  {
    id: "workflow.dynamic.agent-types",
    label: "agent types",
    classification: CapabilityClassification.DYNAMIC_REFERENCE,
    support: CapabilitySupport.SUPPORTED,
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    origin: CapabilityOrigin.LIVE_CONFIGURATION,
    lifecycle: PRESENT_AT,
    signature: null,
    optionShape: null,
    constraints: [
      "live values must not be copied into static contract data",
      "its `tools` frontmatter (allowlist) and `disallowedTools` frontmatter (denylist) filter subagent-visible tools (applyToolRule: filter by allowlist first, then strip the denylist)",
      "its `skills` frontmatter determines the allowlist of subagent-visible skills (FilteredSkillsLoader); [] means zero skills; call-site `agent({ skills })` overrides it",
      "its `contextMode` frontmatter is `focused` (default: no host AGENTS.md / APPEND_SYSTEM.md) or `legacy`; call-site overrides it",
      "`subagentSkillPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra skill directories are visible only to subagents; the main session does not scan them",
      "`subagentExtensionPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra extension packages are likewise visible only to subagents; the main-session loader does not load them",
    ],
    enforcementOwner: "agent-registry",
    runtimeBinding: null,
    behaviorEvidence: ["tests/unit/workflow/shared-store.test.ts", "tests/unit/workflow/workflow-capability-contract.test.ts", "tests/unit/workflow/context-mode-and-skills.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "agent-types" },
    dynamicReference: "agent-types",
  },
];

/** 运行时组装与每个静态视图使用的权威带版本清单。 */
export const WORKFLOW_CAPABILITY_DEFINITION: WorkflowCapabilityDefinition = {
  versions: {
    extension: packageJson.version,
    format: { kind: "present-at", version: "1.0.0" },
    content: PRESENT_AT,
  },
  optionShapes: [
    AGENT_OPTIONS,
    PHASE_OPTIONS,
    VERIFY_OPTIONS,
    JUDGE_PANEL_OPTIONS,
    LOOP_UNTIL_DRY_OPTIONS,
    RETRY_OPTIONS,
    GATE_OPTIONS,
  ],
  capabilities,
  dynamicReferences: [
    {
      id: "model-routes",
      owner: "model-tier-config",
      itemShape: "{ name: string; description?: string }",
      connection: "loadModelTierConfig",
    },
    {
      id: "agent-types",
      owner: "agent-registry",
      itemShape: "{ name: string; description?: string }",
      connection: "loadAgentRegistry",
    },
  ],
};
