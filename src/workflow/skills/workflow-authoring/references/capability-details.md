<!-- GENERATED from WORKFLOW_CAPABILITY_CONTRACT; do not edit by hand. -->
# Workflow exhaustive capability facts

Contract format: `1.0.0`<br>
Contract content / skill / extension: `2.2.0`

Each fact below is projected from the installed extension's capability contract. Put interpretive judgment in the [hand-written reference](runtime.md) beside this file.

<a id="agent"></a>
## agent

- Classification: `runtime-global`
- Support: `supported`
- Signature: `agent(prompt, options?) => Promise<string \| structured value \| null>`
- Option shape: `agent-options`
- `label`: string (optional, default derived from phase and call count)
- `userId`: string (optional, default the agentType's userId, else none, provider-level per-user cache/throttle isolation; overrides the agentType frontmatter userId, must match [a-zA-Z0-9\-_]+ (≤ 512 chars); never pass PII)
- `phase`: string (optional, default the current phase)
- `schema`: plain JSON Schema (optional)
- `model`: string (optional, highest-priority exact model selector)
- `thinking`: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" (optional, call-site value overrides agentType thinking; selected model suffix takes precedence; invalid values fail before dispatch)
- `tier`: string (optional, configured route name, dynamic reference: model-routes)
- `isolation`: "worktree" | false (optional)
- `sandbox`: boolean (optional, default false, adopts the current-session sandbox policy boundary and mode for this agent call; mode=off falls back to subprocess, call-site decision only; true participates in journal replay identity)
- `keepWorktree`: boolean (optional, default true)
- `cwd`: string (optional, non-empty absolute existing directory; resolved to its real path, coding tools and session cwd use the target directory; settings and AGENTS/skill resources also use it unless explicitly injected by the embedding host, cannot combine with worktree isolation)
- `thread`: string (optional, non-empty name; same-name calls must be sequential)
- `agentType`: string (optional, must name a type in the run's agent registry snapshot, unknown, empty, or whitespace-only names throw AGENT_TYPE_NOT_FOUND before dispatch (no silent default tools/model fallback); omit or undefined keeps default tools/model, dynamic reference: agent-types)
- `skills`: string[] (optional, call-site allowlist overrides agentType skills; [] means zero skills; omitted keeps agentType (or all loaded skills), when set (including []), participates in journal replay identity alongside prompt/model/phase/agentType)
- `contextMode`: "focused" | "legacy" (optional, default "focused", focused does not load host AGENTS.md / APPEND_SYSTEM.md into the subagent; legacy keeps the previous loader behavior; call-site overrides agentType; non-default values participate in journal replay identity)
- `timeoutMs`: number | null (optional, default run timeout; null disables)
- `retries`: number (optional, default run retry count, call-level values must be a non-negative integer; anything else is rejected with SCRIPT_VALIDATION_ERROR (never silently clamped to 0), the run-level agentRetries is floored and clamped to 0..3 (it is persisted, so history must stay loadable))
- `maxCost`: number (optional, soft per-agent maxCost gate on this call's committed tokenUsage.cost (same units as the provider), checked after success and usage commit, before journal; overrun throws COST_BUDGET_EXHAUSTED (fatal); omit = unlimited, when set, participates in journal replay identity)
- `hostGate`: string | { command: string; timeoutMs?, cwd?, env?, forceOnReplay? } (optional, command check after a successful agent result, before journal commit; not the quality helper gate(), string form or { command, timeoutMs?, cwd?, env?, forceOnReplay? }; timeoutMs is milliseconds (omit → 120000); unknown fields fail validation, managed runs require an admitted container tool backend, use the boundary workspace roots, and reject separate gate cwd or env, only standalone runners support an absolute cwd under the run root and a string env overlay with sensitive names rejected, non-zero exit, timeout, buffer overrun, or spawn failure throws HOST_GATE_FAILED (fatal; does not retry the agent), empty or whitespace-only command fails validation before dispatch; omit to skip, replay skips the command by default; forceOnReplay requires an authorized live rerun in managed execution; command and explicit options participate in replay identity)
- Constraints: a call throws when execution fails, unless an eligible retry is admitted; an explicit per-agent stop parks the local call rather than skipping it
- Constraints: schema noncompliance after bounded structured-output repair fails the call without agent retries
- Constraints: per-agent retries override invocation retries; call-level values are validated, run-level values are floored and clamped to 0..3
- Constraints: in managed runs, neither a retry budget nor a recorded session authorizes repeating a possibly started attempt
- Constraints: managed recovery reuses a verified prefix or proven completed peers in a synchronous batch; a miss does not authorize repeating external work
- Constraints: a named thread retains its full Pi transcript and session identity only within one uninterrupted workflow invocation
- Constraints: threaded calls are live-execution replay barriers; their checkpoints cannot substitute for the session history
- Constraints: same-thread calls must be sequential; threads cannot use worktree isolation
- Constraints: a named thread's canonical cwd is fixed by its first call; a later call using that name with a different cwd fails validation instead of reusing the prior transcript
- Constraints: an explicit cwd must be a non-empty absolute existing directory; its real path determines coding tools and session cwd; default settings and AGENTS/skill resources follow it while embedding-host dependency overrides remain authoritative; it participates in replay identity and cannot combine with worktree isolation
- Constraints: selector priority is explicit model > agentType model > tier > phase model > metadata model > implicit medium > session default
- Constraints: an explicit model, agentType model, tier, or phase model that resolves to an unavailable model throws MODEL_NOT_FOUND naming the source (e.g. the tier and what it resolved to) instead of falling back
- Constraints: an agentType that is absent from the run's registry snapshot, or is empty/whitespace-only, throws AGENT_TYPE_NOT_FOUND before dispatch (and before capacity/budget gates); it does not fall back to default tools/model; omit or undefined keeps the default
- Constraints: only the implicit default medium tier (no explicit model, tier, agentType, or phase model requested) degrades to the session default when unavailable, logging a one-time run-visible warning instead of throwing
- Constraints: requested worktree isolation fails closed before agent execution if git cannot create the worktree; it never falls back to the shared checkout
- Constraints: isolation: false opts out of an agentType worktree default
- Constraints: keepWorktree defaults true (worktree kept for merge); false deletes after the call
- Constraints: each live execution creates a uniquely owned worktree; retries or reattach never reuse or overwrite a retained worktree
- Constraints: call-site skills (including []) participate in journal replay identity; agentType skills participate via the resolved definition key
- Constraints: contextMode defaults to focused; legacy (and other non-default values) participate in journal replay identity
- Constraints: hostGate is a command check (not gate()); managed runs require an authorized container backend and never execute it as part of replay
- Constraints: maxCost is a soft per-call cost gate checked after usage commit (before journal); overrun throws COST_BUDGET_EXHAUSTED; when set, participates in journal replay identity
- Constraints: use parallelSettled for optional work without named phases; do not use null to infer that an agent failed

<a id="parallel"></a>
## parallel

- Classification: `runtime-global`
- Support: `supported`
- Signature: `parallel(thunks) => Promise<Array<unknown>>`
- Constraints: requires functions rather than promises
- Constraints: result order matches input order
- Constraints: fail-fast: the first rejection stops new dispatch, cancels siblings, waits for them to settle, then throws the original failure
- Constraints: failures are never converted to null — a null element is always a real value returned by the agent
- Constraints: use parallelSettled when partial failure is acceptable

<a id="parallelsettled"></a>
## parallelSettled

- Classification: `runtime-global`
- Support: `supported`
- Signature: `parallelSettled(thunks) => Promise<Array<{ok:true,value} \| {ok:false,error}>>`
- Constraints: requires functions rather than promises
- Constraints: result order matches input order
- Constraints: collects per-call failures (agent exhausted, empty output, host gate, script business errors)
- Constraints: never collects runtime-level conditions: abort/pause, ownership loss, persistence failure, budget exhaustion, runtime fatal — these always throw

<a id="pipeline"></a>
## pipeline

- Classification: `runtime-global`
- Support: `supported`
- Signature: `pipeline(items, ...stages) => Promise<Array<unknown \| null>>`
- Constraints: items run concurrently while stages per item run sequentially
- Constraints: each stage receives previousValue, originalItem, and zero-based index
- Constraints: a null stage result is passed to the next stage; authors must guard missing coverage explicitly
- Constraints: a stage that throws rejects the whole pipeline (fail-fast); use parallelSettled for partial-failure workflows

<a id="workflow"></a>
## workflow

- Classification: `runtime-global`
- Support: `supported`
- Signature: `workflow(savedNameOrScript, childArgs?) => Promise<unknown>`
- Constraints: only one level of nesting allowed
- Constraints: shares limiters, counters, token accounting, and the shared store
- Constraints: a saved name from loadSavedWorkflow wins; otherwise a script body containing a newline or the text export const meta runs inline
- Constraints: an unknown name throws; built-in pattern names are not resolved inside workflow()
- Constraints: nested frames can replay their own matching entries when the parent prefix allows it; managed runs reject unpinned nested definitions

<a id="verify"></a>
## verify

- Classification: `runtime-global`
- Support: `supported`
- Signature: `verify(item: unknown, options?: { reviewers?: number; threshold?: number; lens?: string \| string[] }) => Promise<{ real: boolean; realCount: number; total: number; votes: Array<{ real: boolean; reason?: string }> }>`
- Option shape: `verify-options`
- `reviewers`: number (optional, default 2, default only when omitted/undefined; a provided value (including null) must be a finite integer ≥ 1, otherwise a TypeError is thrown)
- `threshold`: number (optional, default 0.5)
- `lens`: string | string[] (optional)
- Constraints: external abort takes priority over capacity precheck; reviewers do not start
- Constraints: each reviewer counts as 1 logical agent call (default 2); the full review fan-out is prechecked before starting
- Constraints: agent execution retries do not occupy extra slots
- Constraints: failed reviews do not count; successful votes form the denominator of realCount / total
- Constraints: threshold comparison is inclusive (≥); real is false when no review succeeds
- Constraints: multiple lenses rotate across reviewers

<a id="judgepanel"></a>
## judgePanel

- Classification: `runtime-global`
- Support: `supported`
- Signature: `judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> }>`
- Option shape: `judge-panel-options`
- `judges`: number (optional, default 3, default only when omitted/undefined; a provided value (including null) must be a finite integer ≥ 1, otherwise a TypeError is thrown)
- `rubric`: string (optional, default "overall quality and correctness")
- Constraints: external abort takes priority over capacity precheck; judges do not start
- Constraints: consumes valid attempts × judges slots (dense inputs attempts.length × judges; default judges 3); the full normalized fan-out is prechecked before starting
- Constraints: sparse holes in attempts are absent candidates and occupy no slots; valid candidates keep their original input index
- Constraints: agent execution retries do not occupy extra slots
- Constraints: failed judgments do not count; each candidate's score averages only successful judgments
- Constraints: a candidate with no successful judgments scores 0
- Constraints: the highest average score wins, with the stable input index as tiebreaker; an empty candidate list is rejected instead of resolving to undefined

<a id="loopuntildry"></a>
## loopUntilDry

- Classification: `runtime-global`
- Support: `supported`
- Signature: `loopUntilDry(options: { round: (roundIndex: number) => unknown[] \| Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>`
- Option shape: `loop-until-dry-options`
- `round`: (roundIndex: number) => unknown[] | Promise<unknown[]> (required)
- `key`: (item: unknown) => string (optional, default JSON.stringify)
- `consecutiveEmpty`: number (optional, default 2, authors should provide a finite integer; values below 1 are set to 1 at runtime)
- `maxRounds`: number (optional, default 50, authors must provide a finite positive integer)
- Constraints: roundIndex is zero-based; null, non-array, or duplicate-only round results count as empty
- Constraints: the helper can return accumulated items on token or agent limits, but cannot clear run-level failures or satisfy a failed named phase
- Constraints: the returned array does not report the termination source (no new findings, maxRounds, or capacity exhaustion)
- Constraints: authors must preserve failed-round identity and the real termination status outside helper functions

<a id="completenesscheck"></a>
## completenessCheck

- Classification: `runtime-global`
- Support: `supported`
- Signature: `completenessCheck(taskArgs: unknown, results: unknown) => Promise<{ complete: boolean; missing?: string[] } \| null>`
- Constraints: external abort takes priority over capacity precheck; review does not start
- Constraints: consumes 1 logical agent call; capacity is prechecked before starting
- Constraints: agent execution retries do not occupy extra slots
- Constraints: only the first 4,000 characters of the serialized result evidence are sent to the reviewer
- Constraints: missing is optional; an unavailable individual review produces null; run-level failures propagate
- Constraints: large evidence sets must be chunked or summarized before relying on advisory conclusions

<a id="retry"></a>
## retry

- Classification: `runtime-global`
- Support: `supported`
- Signature: `retry(thunk: (attempt: number) => unknown \| Promise<unknown>, options?: { attempts?: number; until?: (result: unknown) => boolean }) => Promise<unknown>`
- Option shape: `retry-options`
- `attempts`: number (optional, default 3, authors must provide a finite integer; values below 1 are set to 1 at runtime)
- `until`: (result: unknown) => boolean (optional, default accepts the first result when omitted, must be synchronous; use gate for async validation)
- Constraints: attempt is zero-based; attempts counts total thunk invocations
- Constraints: until must be synchronous; a returned Promise is treated as truthy and the first result is accepted
- Constraints: when until is omitted, the first result is accepted regardless of attempts
- Constraints: stops when until(result) is true; on exhaustion returns only the last result without attempt metadata
- Constraints: when overriding the default, authors must provide a finite attempts cap

<a id="gate"></a>
## gate

- Classification: `runtime-global`
- Support: `supported`
- Signature: `gate(thunk: (feedback: string \| undefined, attempt: number) => unknown \| Promise<unknown>, validator: (value: unknown) => { ok: boolean; feedback?: string } \| Promise<{ ok: boolean; feedback?: string }>, options?: { attempts?: number }) => Promise<{ ok: boolean; value: unknown; attempts: number }>`
- Option shape: `gate-options`
- `attempts`: number (optional, default 3, authors must provide a finite integer; values below 1 are set to 1 at runtime)
- Constraints: feedback is undefined on the first thunk call, then receives the previous validator's feedback string
- Constraints: thunk's attempt is zero-based, while the returned attempts count is one-based
- Constraints: the value is accepted when validator returns an object with a truthy ok property; bare booleans are not accepted
- Constraints: on exhaustion returns ok false, the last value, and the capped attempts count
- Constraints: when overriding the default, authors must provide a finite attempts cap

<a id="log"></a>
## log

- Classification: `runtime-global`
- Support: `supported`
- Signature: `log(message) => void`

<a id="phase"></a>
## phase

- Classification: `runtime-global`
- Support: `supported`
- Signature: `phase(title, options?) => Promise<void>`
- Option shape: `phase-options`
- `budget`: number (optional, positive soft pre-call token gate)
- Constraints: optional: ungrouped scripts can call agents directly; use await phase(title) for explicit barriers
- Constraints: without named phases the host settles outstanding calls and helpers may return partial votes
- Constraints: declared titles are unique and run in order; failed or outstanding work, including missing review votes, blocks the next phase
- Constraints: phase budget is a soft pre-call gate

<a id="args"></a>
## args

- Classification: `runtime-global`
- Support: `supported`
- Signature: `args: unknown`

<a id="cwd"></a>
## cwd

- Classification: `runtime-global`
- Support: `supported`
- Signature: `cwd: string`

<a id="process"></a>
## process

- Classification: `runtime-global`
- Support: `supported`
- Signature: `process: { cwd(): string }`

<a id="budget"></a>
## budget

- Classification: `runtime-global`
- Support: `supported`
- Signature: `budget: { total, spent(), remaining(), costTotal, spentCost(), remainingCost() }`
- Constraints: frozen view over shared soft token and cost accounting
- Constraints: total/spent/remaining track tokenUsage.total; costTotal/spentCost/remainingCost track tokenUsage.cost (same units as the provider)
- Constraints: spend accrues after agents finish, so in-flight work can overshoot
- Constraints: nested workflows share the same accounting

<a id="tool-input-script"></a>
## script

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `script?: string`
- Constraints: the raw JavaScript workflow source, required for a new run unless `name` is given

<a id="tool-input-name"></a>
## name

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `name?: string`
- Constraints: resolves project/user saved workflows first, then matches one of the 2 built-in patterns (deep-research, plan)
- Constraints: mutually exclusive with reattachFromRunId

<a id="tool-input-args"></a>
## args

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `args?: unknown`

<a id="tool-input-background"></a>
## background

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `background?: boolean = true`
- Constraints: background workflows run headless and never ask the user anything

<a id="tool-input-maxagents"></a>
## maxAgents

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `maxAgents?: number = 1000`
- Constraints: a default, not a hard product cap
- Constraints: counts logical agent calls in the shared run tree, including quality-helper expansion: verify = reviewers, judgePanel = valid attempts × judges (dense inputs attempts.length × judges), completenessCheck = 1
- Constraints: agent execution retries do not occupy extra slots; retry(), gate(), and loopUntilDry() callbacks count by their respective bounded planned invocation counts

<a id="tool-input-concurrency"></a>
## concurrency

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `concurrency?: number`
- Constraints: runtime clamps to 1..16

<a id="tool-input-agentretries"></a>
## agentRetries

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `agentRetries?: number = configured value or 0`
- Constraints: floored and clamped to 0..3; does not authorize repeating an attempt that may have started

<a id="tool-input-agenttimeoutms"></a>
## agentTimeoutMs

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `agentTimeoutMs?: number = configured default or unbounded`

<a id="tool-input-tokenbudget"></a>
## tokenBudget

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `tokenBudget?: number = configured default or unlimited`
- Constraints: soft maxTokens pre-call gate (tokenUsage.total); in-flight work may overrun

<a id="tool-input-costbudget"></a>
## costBudget

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `costBudget?: number = unlimited`
- Constraints: soft run-level cost pre-call gate (tokenUsage.cost); same overrun semantics as tokenBudget; exhausted throws COST_BUDGET_EXHAUSTED

<a id="tool-input-reattachfromrunid"></a>
## reattachFromRunId

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `reattachFromRunId?: string`
- Constraints: plain reattachment uses the stored definition; changed scripts or global arguments are rejected
- Constraints: an unchanged run can replay the matching, valid prefix; repeating work that may already have started can require confirmation
- Constraints: always runs in the background

<a id="tool-input-replaypolicy"></a>
## replayPolicy

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `replayPolicy?: "prefix" \| "replay-completed" = "prefix"`
- Constraints: applies only together with reattachFromRunId
- Constraints: ordinary prefix replay stops at the first gap; managed recovery can select a verified independent batch automatically
- Constraints: managed runs conservatively use prefix when a closed independent window cannot be proved; replay-completed does not override that requirement
- Constraints: replay checks Store prerequisites; a fingerprint match alone does not prove external state is unchanged

<a id="tool-input-forcelivefromcallid"></a>
## forceLiveFromCallId

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `forceLiveFromCallId?: string`
- Constraints: applies only together with reattachFromRunId
- Constraints: deprecated explicit rerun request at a recorded callId, not permission to retry; prefer workflow_control action=recover with callId
- Constraints: the cut and new generation commit together; nested or unproved concurrent scopes can widen to the root
- Constraints: an invalidated result stays in history and cannot regain replay eligibility when the rerun fails

<a id="metadata"></a>
## export const meta

- Classification: `script-contract`
- Support: `supported`
- Signature: `export const meta = { name: string, description: string, phases?: Array<string \| { title: string; detail?: string; model?: string }>, model?: string }`
- Constraints: must be the first statement
- Constraints: name and description must be non-empty strings
- Constraints: phases entries may be a non-empty string shorthand or { title } (empty/whitespace title rejected)
- Constraints: metadata must use literal values; expressions such as string concatenation and template interpolation are rejected
- Constraints: the meta declaration is the only legal export because the rest of the body runs inside an async function

<a id="return-value"></a>
## workflow return value

- Classification: `script-contract`
- Support: `supported`
- Signature: `return JSON-serializable data`
- Constraints: do not return functions, Promises, cyclic objects, BigInts, or runtime handles

<a id="determinism"></a>
## deterministic script execution

- Classification: `script-contract`
- Support: `supported`
- Signature: —
- Constraints: Date.now(), Math.random(), and parameterless new Date() are unavailable
- Constraints: timestamps and randomness are passed in via args

<a id="model-routes"></a>
## model routes

- Classification: `dynamic-reference`
- Support: `supported`
- Signature: —
- Constraints: live values must not be copied into static contract data
- Dynamic reference owner: `model-tier-config`
- Item shape: `{ name: string; description?: string }`
- Future lookup connection: `loadModelTierConfig`
- Live values are not copied into static references.

<a id="agent-types"></a>
## agent types

- Classification: `dynamic-reference`
- Support: `supported`
- Signature: —
- Constraints: live values must not be copied into static contract data
- Constraints: its `tools` frontmatter (allowlist) and `disallowedTools` frontmatter (denylist) filter subagent-visible tools (applyToolRule: filter by allowlist first, then strip the denylist)
- Constraints: its `skills` frontmatter determines the allowlist of subagent-visible skills (FilteredSkillsLoader); [] means zero skills; call-site `agent({ skills })` overrides it
- Constraints: its `contextMode` frontmatter is `focused` (default: no host AGENTS.md / APPEND_SYSTEM.md) or `legacy`; call-site overrides it
- Constraints: `subagentSkillPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra skill directories are visible only to subagents; the main session does not scan them
- Constraints: `subagentExtensionPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra extension packages are likewise visible only to subagents; the main-session loader does not load them
- Dynamic reference owner: `agent-registry`
- Item shape: `{ name: string; description?: string }`
- Future lookup connection: `loadAgentRegistry`
- Live values are not copied into static references.
