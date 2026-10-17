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

const REFERENCE_PATH = "skills/workflow-authoring/references/capability-details.md";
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
    option("phase", "string", true, "the current phase"),
    option("schema", "plain JSON Schema", true),
    option("model", "string", true, null, ["highest-priority exact model selector"]),
    option("thinking", '"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"', true, null, [
      "call-site value overrides agentType thinking; selected model suffix takes precedence; invalid values fail before dispatch",
    ]),
    option("tier", "string", true, null, ["configured route name"], "model-routes"),
    option("isolation", '"worktree" | false', true),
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
      "when set (including []), participates in journal resume identity alongside prompt/model/phase/agentType",
    ]),
    option("contextMode", '"focused" | "legacy"', true, '"focused"', [
      "focused does not load host AGENTS.md / APPEND_SYSTEM.md into the subagent; legacy keeps the previous loader behavior; call-site overrides agentType; non-default values participate in journal resume identity",
    ]),
    option("timeoutMs", "number | null", true, "run timeout; null disables"),
    option("retries", "number", true, "run retry count", ["finite values are floored and clamped to 0..3"]),
    option("maxCost", "number", true, null, [
      "soft per-agent maxCost gate on this call's committed tokenUsage.cost (same units as the provider)",
      "checked after success and usage commit, before journal; overrun throws COST_BUDGET_EXHAUSTED (nonrecoverable); omit = unlimited",
      "when set, participates in journal resume identity",
    ]),
    option("hostGate", 'string | { command: string; timeoutMs?, cwd?, env?, forceOnReplay? }', true, null, [
      "host shell command run after a successful agent result and before journal commit (/bin/sh -c); not the quality helper gate()",
      "string form or { command, timeoutMs?, cwd?, env?, forceOnReplay? }; timeoutMs is milliseconds (omit → 120000); unknown fields fail validation",
      "cwd must be an absolute directory inside the sealed run baseCwd; omit → agent effective cwd (explicit cwd, else worktree, else baseCwd)",
      "env overlays process.env with string values; sensitive key names are rejected; omit → inherit process.env",
      "non-zero exit, timeout, buffer overrun, or spawn failure throws HOST_GATE_FAILED (nonrecoverable; does not retry the agent)",
      "empty or whitespace-only command fails validation before dispatch; omit to skip",
      "journal replay hits skip the command by default; set forceOnReplay:true to re-run on replay; command and explicit timeoutMs/cwd/env/forceOnReplay participate in journal resume identity",
    ]),
  ],
};
const CHECKPOINT_OPTIONS: OptionShape = {
  id: "checkpoint-options",
  options: [
    option("default", "unknown", true, "required for headless:\"default\"; omit → abort"),
    option("headless", '"default" | "abort"', true, '"abort"'),
    option("kind", '"confirm" | "input" | "select"', true, '"confirm"'),
    option("choices", "string[]", true),
    option("timeoutMs", "number", true),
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
  behaviorEvidence: options.evidence ?? ["tests/workflow-runtime-globals.test.ts"],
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
  behaviorEvidence: ["tests/workflow-tool.test.ts"],
  staticReference: { path: REFERENCE_PATH, anchor: `tool-input-${name.toLowerCase()}` },
  dynamicReference: null,
});

const capabilities: readonly CapabilityDescriptor[] = [
  runtimeGlobal("agent", {
    transport: RuntimeTransport.RPC,
    signature: "agent(prompt, options?) => Promise<string | structured value | null>",
    optionShape: "agent-options",
    constraints: [
      "recoverable failures return null after retries; nonrecoverable failures throw",
      "schema noncompliance after bounded structured-output repair is nonrecoverable and bypasses agent retries",
      "per-agent retries override invocation retries; retries are floored and clamped to 0..3",
      "under the default prefix resume policy, resume replays only the longest unchanged prefix; the first miss and every later call execute live (see the resumeMode tool input)",
      "a named thread retains its full Pi transcript and session identity only within one uninterrupted workflow invocation",
      "threaded calls are live-execution resume barriers and are never journaled",
      "same-thread calls must be sequential; threads cannot use worktree isolation",
      "a named thread's canonical cwd is fixed by its first call; a later call using that name with a different cwd fails validation instead of reusing the prior transcript",
      "an explicit cwd must be a non-empty absolute existing directory; its real path determines coding tools and session cwd; default settings and AGENTS/skill resources follow it while embedding-host dependency overrides remain authoritative; it participates in resume identity and cannot combine with worktree isolation",
      "selector priority is explicit model > agentType model > tier > phase model > metadata model > implicit medium > session default",
      "an explicit model, agentType model, tier, or phase model that resolves to an unavailable model throws MODEL_NOT_FOUND naming the source (e.g. the tier and what it resolved to) instead of falling back",
      "an agentType that is absent from the run's registry snapshot, or is empty/whitespace-only, throws AGENT_TYPE_NOT_FOUND before dispatch (and before capacity/budget gates); it does not fall back to default tools/model; omit or undefined keeps the default",
      "only the implicit default medium tier (no explicit model, tier, agentType, or phase model requested) degrades to the session default when unavailable, logging a one-time run-visible warning instead of throwing",
      "requested worktree isolation fails closed before agent execution if git cannot create the worktree; it never falls back to the shared checkout",
      "isolation: false opts out of an agentType worktree default",
      "keepWorktree defaults true (worktree kept for merge); false deletes after the call",
      "each live execution creates a uniquely owned worktree; retries or resume never reuse or overwrite a retained worktree",
      "call-site skills (including []) participate in journal resume identity; agentType skills participate via the resolved definition key",
      "contextMode defaults to focused; legacy (and other non-default values) participate in journal resume identity",
      "hostGate is a host shell check after success (not gate()); string or {command,timeoutMs?,cwd?,env?,forceOnReplay?}; failure is HOST_GATE_FAILED; when set (command + explicit fields), participates in journal resume identity; replay skips re-run unless forceOnReplay",
      "maxCost is a soft per-call cost gate checked after usage commit (before journal); overrun throws COST_BUDGET_EXHAUSTED; when set, participates in journal resume identity",
      "recoverable agent failures return null after retries — authors must treat null as missing coverage (stable IDs + failure ledger) and must not silently filter it away before downstream prompts",
    ],
    evidence: ["tests/workflow-manager.test.ts", "tests/shared-store.test.ts", "tests/structured-output.test.ts", "tests/context-mode-and-skills.test.ts", "tests/agenttype-fail-closed.test.ts", "tests/host-gate-and-cost-budget.test.ts"],
  }),
  runtimeGlobal("parallel", {
    signature: "parallel(thunks) => Promise<Array<unknown | null>>",
    constraints: [
      "requires functions rather than promises",
      "result order matches input order",
      "recoverable thunk failures become null; nonrecoverable failures throw",
    ],
  }),
  runtimeGlobal("pipeline", {
    signature: "pipeline(items, ...stages) => Promise<Array<unknown | null>>",
    constraints: [
      "items run concurrently while stages per item run sequentially",
      "each stage receives previousValue, originalItem, and zero-based index",
      "a null stage result is passed to the next stage; authors must guard missing coverage explicitly",
      "recoverable stage failures become null; nonrecoverable failures throw",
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
      "nested workflows do not reuse the parent's resume journal",
    ],
    evidence: ["tests/workflow-saved.test.ts", "tests/shared-store.test.ts", "tests/workflow-value.test.ts"],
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
    evidence: ["tests/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("judgePanel", {
    transport: RuntimeTransport.RPC,
    signature:
      "judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> } | undefined>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "judge-panel-options",
    constraints: [
      "external abort takes priority over capacity precheck; judges do not start",
      "consumes valid attempts × judges slots (dense inputs attempts.length × judges; default judges 3); the full normalized fan-out is prechecked before starting",
      "sparse holes in attempts are absent candidates and occupy no slots; valid candidates keep their original input index",
      "agent execution retries do not occupy extra slots",
      "failed judgments do not count; each candidate's score averages only successful judgments",
      "a candidate with no successful judgments scores 0",
      "the highest average score wins, with the stable input index as tiebreaker; empty input returns undefined",
    ],
    evidence: ["tests/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("loopUntilDry", {
    signature:
      "loopUntilDry(options: { round: (roundIndex: number) => unknown[] | Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "loop-until-dry-options",
    constraints: [
      "roundIndex is zero-based; null, non-array, or duplicate-only round results count as empty",
      "when the token budget or agent cap is exhausted, returns the accumulated partial array instead of throwing",
      "the returned array does not report the termination source (no new findings, maxRounds, or capacity exhaustion)",
      "authors must preserve failed-round identity and the real termination status outside helper functions",
    ],
    evidence: ["tests/quality-stdlib.test.ts"],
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
      "missing is optional; recoverable review failures return null",
      "large evidence sets must be chunked or summarized before relying on advisory conclusions",
    ],
    evidence: ["tests/quality-stdlib.test.ts"],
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
    evidence: ["tests/quality-stdlib.test.ts"],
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
    evidence: ["tests/quality-stdlib.test.ts"],
  }),
  runtimeGlobal("checkpoint", {
    transport: RuntimeTransport.RPC,
    signature: "checkpoint(prompt, options?) | checkpoint({ kind, checkpointId, payload }) => Promise<unknown>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    optionShape: "checkpoint-options",
    constraints: [
      "kind select needs a non-empty choices list and ui.select; kind input needs ui.input; missing primitive / cancel / timeout uses explicit default or aborts",
      "an unanswered dialog (cancelled, or timeoutMs elapsed) uses explicit default if set; otherwise fails closed (abort) — never silent-approves",
      "consumes one agent slot and no tokens",
      "journaled answers replay only within an unchanged resume prefix",
      "object checkpoints accept an open kind identifier, persist their JSON payload, and pause the run",
      "a controller attaches a lossless-JSON response to the run and checkpoint before workflow_control resumes with only the exact run ID and checkpoint ID",
      "status exposes only checkpoint ID, kind, and status; the durable response never enters model-visible output",
      "durable checkpoint responses resume the same run ID, are journaled before continuation, and reject stale or conflicting delivery",
    ],
    evidence: ["tests/checkpoint.test.ts", "tests/workflow-manager.test.ts", "tests/workflow-control-tool.test.ts"],
  }),
  runtimeGlobal("waitForSignal", {
    transport: RuntimeTransport.RPC,
    signature: "waitForSignal(name: string, options?: { timeoutMs?: number }) => Promise<{ name: string; payload?: unknown; at: string }>",
    discovery: DiscoveryPlacement.WORKFLOW_AUTHORING_SKILL,
    constraints: [
      "DW in-process only: not Pi waitForEvent; not cross-machine durable sleep",
      "signals are buffered per runId in the host process; delivery via workflow_control action signal or /workflows signal",
      "aborts with the run AbortSignal; optional timeoutMs rejects with AGENT_TIMEOUT",
    ],
    evidence: ["tests/provable-dispatch-p1.test.ts"],
  }),
  runtimeGlobal("log", { transport: RuntimeTransport.RPC, signature: "log(message) => void" }),
  runtimeGlobal("phase", {
    transport: RuntimeTransport.RPC,
    signature: "phase(title, options?) => void",
    optionShape: "phase-options",
    constraints: ["phase budget is a soft pre-call gate"],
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
  toolInput("script", "script?: string", ["the raw JavaScript workflow source, required unless `name` is given"]),
  toolInput("name", "name?: string", [
    "resolves project/user saved workflows first, then matches one of the 2 built-in patterns (deep-research, plan)",
    "mutually exclusive with resumeFromRunId",
  ]),
  toolInput("args", "args?: unknown"),
  toolInput("background", "background?: boolean = true", [
    "background workflows run headless; use background false when a checkpoint needs foreground confirmation",
  ]),
  toolInput("maxAgents", "maxAgents?: number = 1000", [
    "a default, not a hard product cap",
    "counts logical agent calls in the shared run tree, including quality-helper expansion: verify = reviewers, judgePanel = valid attempts × judges (dense inputs attempts.length × judges), completenessCheck = 1",
    "agent execution retries do not occupy extra slots; retry(), gate(), and loopUntilDry() callbacks count by their respective bounded planned invocation counts",
  ]),
  toolInput("concurrency", "concurrency?: number", ["runtime clamps to 1..16"]),
  toolInput("agentRetries", "agentRetries?: number = configured value or 0", ["floored and clamped to 0..3"]),
  toolInput("agentTimeoutMs", "agentTimeoutMs?: number = configured default or unbounded"),
  toolInput("tokenBudget", "tokenBudget?: number = configured default or unlimited", [
    "soft maxTokens pre-call gate (tokenUsage.total); in-flight work may overrun",
  ]),
  toolInput("costBudget", "costBudget?: number = unlimited", [
    "soft run-level cost pre-call gate (tokenUsage.cost); same overrun semantics as tokenBudget; exhausted throws COST_BUDGET_EXHAUSTED",
  ]),
  toolInput("resumeFromRunId", "resumeFromRunId?: string", [
    "resumes a previously unfinished run with the edited script",
    "under the default prefix policy, unchanged positional agent calls replay from cache until the first changed, inserted, or never-completed call",
    "always runs in the background",
  ]),
  toolInput("resumeMode", 'resumeMode?: "prefix" | "replay-completed" = "prefix"', [
    "applies only together with resumeFromRunId",
    "prefix: the first changed, new, or never-completed call and every later call re-run live",
    "replay-completed: completed calls replay across a never-completed gap only when dispatched concurrently with the gap in one parallel() or pipeline(); a changed call still re-runs its whole suffix",
    "an explicit choice persists on the run; later resumes keep it unless overridden",
    "shared-store and filesystem results are not hash-checked and can replay stale across a gap",
  ]),
  toolInput("forceLiveFromCallId", "forceLiveFromCallId?: string", [
    "applies only together with resumeFromRunId",
    "forces live execution from this callId (runId:callIndex) onward; earlier matching calls may still replay",
    "mutually exclusive with forceLiveFromCheckpointId; not HITL attach",
    "rejected while a checkpoint is waiting or resuming; finish HITL (attach+resume) or abort first",
    "when this run's frame is force-live, nested workflow() children run fully live (no child journal replay)",
  ]),
  toolInput("forceLiveFromCheckpointId", "forceLiveFromCheckpointId?: string", [
    "applies only together with resumeFromRunId",
    "forces live from a historical durable checkpoint anchor; never attaches a HITL response",
    "mutually exclusive with forceLiveFromCallId",
    "rejected while a checkpoint is waiting or resuming; finish HITL (attach+resume) or abort first",
    "when this run's frame is force-live, nested workflow() children run fully live (no child journal replay)",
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
    behaviorEvidence: ["tests/workflow-parser.test.ts"],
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
    behaviorEvidence: ["tests/workflow-parser.test.ts", "tests/workflow-tool.test.ts"],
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
    behaviorEvidence: ["tests/workflow-parser.test.ts", "tests/workflow-runtime-globals.test.ts"],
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
    behaviorEvidence: ["tests/workflow-capability-contract.test.ts", "tests/workflow-manager.test.ts"],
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
    behaviorEvidence: ["tests/workflows-models-command.test.ts"],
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
      "its `tools` frontmatter (allowlist) and `disallowedTools` frontmatter (denylist) filter subagent-visible tools (applyToolPolicy: filter by allowlist first, then strip the denylist)",
      "its `skills` frontmatter determines the allowlist of subagent-visible skills (FilteredSkillsLoader); [] means zero skills; call-site `agent({ skills })` overrides it",
      "its `contextMode` frontmatter is `focused` (default: no host AGENTS.md / APPEND_SYSTEM.md) or `legacy`; call-site overrides it",
      "`subagentSkillPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra skill directories are visible only to subagents; the main session does not scan them",
      "`subagentExtensionPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra extension packages are likewise visible only to subagents; the main-session loader does not load them",
    ],
    enforcementOwner: "agent-registry",
    runtimeBinding: null,
    behaviorEvidence: ["tests/shared-store.test.ts", "tests/workflow-capability-contract.test.ts", "tests/context-mode-and-skills.test.ts"],
    staticReference: { path: REFERENCE_PATH, anchor: "agent-types" },
    dynamicReference: "agent-types",
  },
];

/** 运行时组装与每个静态投影使用的权威带版本清单。 */
export const WORKFLOW_CAPABILITY_DEFINITION: WorkflowCapabilityDefinition = {
  versions: {
    extension: packageJson.version,
    format: { kind: "present-at", version: "1.0.0" },
    content: PRESENT_AT,
  },
  optionShapes: [
    AGENT_OPTIONS,
    CHECKPOINT_OPTIONS,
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
