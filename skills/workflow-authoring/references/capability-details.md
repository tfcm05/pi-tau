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
- `phase`: string (optional, default the current phase)
- `schema`: plain JSON Schema (optional)
- `model`: string (optional, highest-priority exact model selector)
- `thinking`: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" (optional, call-site value overrides agentType thinking; selected model suffix takes precedence; invalid values fail before dispatch)
- `tier`: string (optional, configured route name, dynamic reference: model-routes)
- `isolation`: "worktree" | false (optional)
- `keepWorktree`: boolean (optional, default true)
- `cwd`: string (optional, non-empty absolute existing directory; resolved to its real path, coding tools and session cwd use the target directory; settings and AGENTS/skill resources also use it unless explicitly injected by the embedding host, cannot combine with worktree isolation)
- `thread`: string (optional, non-empty name; same-name calls must be sequential)
- `agentType`: string (optional, must name a type in the run's agent registry snapshot, unknown, empty, or whitespace-only names throw AGENT_TYPE_NOT_FOUND before dispatch (no silent default tools/model fallback); omit or undefined keeps default tools/model, dynamic reference: agent-types)
- `skills`: string[] (optional, call-site allowlist overrides agentType skills; [] means zero skills; omitted keeps agentType (or all loaded skills), when set (including []), participates in journal resume identity alongside prompt/model/phase/agentType)
- `contextMode`: "focused" | "legacy" (optional, default "focused", focused does not load host AGENTS.md / APPEND_SYSTEM.md into the subagent; legacy keeps the previous loader behavior; call-site overrides agentType; non-default values participate in journal resume identity)
- `timeoutMs`: number | null (optional, default run timeout; null disables)
- `retries`: number (optional, default run retry count, finite values are floored and clamped to 0..3)
- `maxCost`: number (optional, soft per-agent maxCost gate on this call's committed tokenUsage.cost (same units as the provider), checked after success and usage commit, before journal; overrun throws COST_BUDGET_EXHAUSTED (nonrecoverable); omit = unlimited, when set, participates in journal resume identity)
- `hostGate`: string | { command: string; timeoutMs?, cwd?, env?, forceOnReplay? } (optional, host shell command run after a successful agent result and before journal commit (/bin/sh -c); not the quality helper gate(), string form or { command, timeoutMs?, cwd?, env?, forceOnReplay? }; timeoutMs is milliseconds (omit → 120000); unknown fields fail validation, cwd must be an absolute directory inside the sealed run baseCwd; omit → agent effective cwd (explicit cwd, else worktree, else baseCwd), env overlays process.env with string values; sensitive key names are rejected; omit → inherit process.env, non-zero exit, timeout, buffer overrun, or spawn failure throws HOST_GATE_FAILED (nonrecoverable; does not retry the agent), empty or whitespace-only command fails validation before dispatch; omit to skip, journal replay hits skip the command by default; set forceOnReplay:true to re-run on replay; command and explicit timeoutMs/cwd/env/forceOnReplay participate in journal resume identity)
- Constraints: recoverable failures return null after retries; nonrecoverable failures throw
- Constraints: schema noncompliance after bounded structured-output repair is nonrecoverable and bypasses agent retries
- Constraints: per-agent retries override invocation retries; retries are floored and clamped to 0..3
- Constraints: under the default prefix resume policy, resume replays only the longest unchanged prefix; the first miss and every later call execute live (see the resumeMode tool input)
- Constraints: a named thread retains its full Pi transcript and session identity only within one uninterrupted workflow invocation
- Constraints: threaded calls are live-execution resume barriers and are never journaled
- Constraints: same-thread calls must be sequential; threads cannot use worktree isolation
- Constraints: a named thread's canonical cwd is fixed by its first call; a later call using that name with a different cwd fails validation instead of reusing the prior transcript
- Constraints: an explicit cwd must be a non-empty absolute existing directory; its real path determines coding tools and session cwd; default settings and AGENTS/skill resources follow it while embedding-host dependency overrides remain authoritative; it participates in resume identity and cannot combine with worktree isolation
- Constraints: selector priority is explicit model > agentType model > tier > phase model > metadata model > implicit medium > session default
- Constraints: an explicit model, agentType model, tier, or phase model that resolves to an unavailable model throws MODEL_NOT_FOUND naming the source (e.g. the tier and what it resolved to) instead of falling back
- Constraints: an agentType that is absent from the run's registry snapshot, or is empty/whitespace-only, throws AGENT_TYPE_NOT_FOUND before dispatch (and before capacity/budget gates); it does not fall back to default tools/model; omit or undefined keeps the default
- Constraints: only the implicit default medium tier (no explicit model, tier, agentType, or phase model requested) degrades to the session default when unavailable, logging a one-time run-visible warning instead of throwing
- Constraints: requested worktree isolation fails closed before agent execution if git cannot create the worktree; it never falls back to the shared checkout
- Constraints: isolation: false opts out of an agentType worktree default
- Constraints: keepWorktree defaults true (worktree kept for merge); false deletes after the call
- Constraints: each live execution creates a uniquely owned worktree; retries or resume never reuse or overwrite a retained worktree
- Constraints: call-site skills (including []) participate in journal resume identity; agentType skills participate via the resolved definition key
- Constraints: contextMode defaults to focused; legacy (and other non-default values) participate in journal resume identity
- Constraints: hostGate is a host shell check after success (not gate()); string or {command,timeoutMs?,cwd?,env?,forceOnReplay?}; failure is HOST_GATE_FAILED; when set (command + explicit fields), participates in journal resume identity; replay skips re-run unless forceOnReplay
- Constraints: maxCost is a soft per-call cost gate checked after usage commit (before journal); overrun throws COST_BUDGET_EXHAUSTED; when set, participates in journal resume identity
- Constraints: recoverable agent failures return null after retries — authors must treat null as missing coverage (stable IDs + failure ledger) and must not silently filter it away before downstream prompts

<a id="parallel"></a>
## parallel

- Classification: `runtime-global`
- Support: `supported`
- Signature: `parallel(thunks) => Promise<Array<unknown \| null>>`
- Constraints: requires functions rather than promises
- Constraints: result order matches input order
- Constraints: recoverable thunk failures become null; nonrecoverable failures throw

<a id="pipeline"></a>
## pipeline

- Classification: `runtime-global`
- Support: `supported`
- Signature: `pipeline(items, ...stages) => Promise<Array<unknown \| null>>`
- Constraints: items run concurrently while stages per item run sequentially
- Constraints: each stage receives previousValue, originalItem, and zero-based index
- Constraints: a null stage result is passed to the next stage; authors must guard missing coverage explicitly
- Constraints: recoverable stage failures become null; nonrecoverable failures throw

<a id="workflow"></a>
## workflow

- Classification: `runtime-global`
- Support: `supported`
- Signature: `workflow(savedNameOrScript, childArgs?) => Promise<unknown>`
- Constraints: only one level of nesting allowed
- Constraints: shares limiters, counters, token accounting, and the shared store
- Constraints: a saved name from loadSavedWorkflow wins; otherwise a script body containing a newline or the text export const meta runs inline
- Constraints: an unknown name throws; built-in pattern names are not resolved inside workflow()
- Constraints: nested workflows do not reuse the parent's resume journal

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
- Signature: `judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> } \| undefined>`
- Option shape: `judge-panel-options`
- `judges`: number (optional, default 3, default only when omitted/undefined; a provided value (including null) must be a finite integer ≥ 1, otherwise a TypeError is thrown)
- `rubric`: string (optional, default "overall quality and correctness")
- Constraints: external abort takes priority over capacity precheck; judges do not start
- Constraints: consumes valid attempts × judges slots (dense inputs attempts.length × judges; default judges 3); the full normalized fan-out is prechecked before starting
- Constraints: sparse holes in attempts are absent candidates and occupy no slots; valid candidates keep their original input index
- Constraints: agent execution retries do not occupy extra slots
- Constraints: failed judgments do not count; each candidate's score averages only successful judgments
- Constraints: a candidate with no successful judgments scores 0
- Constraints: the highest average score wins, with the stable input index as tiebreaker; empty input returns undefined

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
- Constraints: when the token budget or agent cap is exhausted, returns the accumulated partial array instead of throwing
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
- Constraints: missing is optional; recoverable review failures return null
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

<a id="checkpoint"></a>
## checkpoint

- Classification: `runtime-global`
- Support: `supported`
- Signature: `checkpoint(prompt, options?) \| checkpoint({ kind, checkpointId, payload }) => Promise<unknown>`
- Option shape: `checkpoint-options`
- `default`: unknown (optional, default required for headless:"default"; omit → abort)
- `headless`: "default" | "abort" (optional, default "abort")
- `kind`: "confirm" | "input" | "select" (optional, default "confirm")
- `choices`: string[] (optional)
- `timeoutMs`: number (optional)
- Constraints: kind select needs a non-empty choices list and ui.select; kind input needs ui.input; missing primitive / cancel / timeout uses explicit default or aborts
- Constraints: an unanswered dialog (cancelled, or timeoutMs elapsed) uses explicit default if set; otherwise fails closed (abort) — never silent-approves
- Constraints: consumes one agent slot and no tokens
- Constraints: journaled answers replay only within an unchanged resume prefix
- Constraints: object checkpoints accept an open kind identifier, persist their JSON payload, and pause the run
- Constraints: a controller attaches a lossless-JSON response to the run and checkpoint before workflow_control resumes with only the exact run ID and checkpoint ID
- Constraints: status exposes only checkpoint ID, kind, and status; the durable response never enters model-visible output
- Constraints: durable checkpoint responses resume the same run ID, are journaled before continuation, and reject stale or conflicting delivery

<a id="waitforsignal"></a>
## waitForSignal

- Classification: `runtime-global`
- Support: `supported`
- Signature: `waitForSignal(name: string, options?: { timeoutMs?: number }) => Promise<{ name: string; payload?: unknown; at: string }>`
- Constraints: DW in-process only: not Pi waitForEvent; not cross-machine durable sleep
- Constraints: signals are buffered per runId in the host process; delivery via workflow_control action signal or /workflows signal
- Constraints: aborts with the run AbortSignal; optional timeoutMs rejects with AGENT_TIMEOUT

<a id="log"></a>
## log

- Classification: `runtime-global`
- Support: `supported`
- Signature: `log(message) => void`

<a id="phase"></a>
## phase

- Classification: `runtime-global`
- Support: `supported`
- Signature: `phase(title, options?) => void`
- Option shape: `phase-options`
- `budget`: number (optional, positive soft pre-call token gate)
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
- Constraints: the raw JavaScript workflow source, required unless `name` is given

<a id="tool-input-name"></a>
## name

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `name?: string`
- Constraints: resolves project/user saved workflows first, then matches one of the 2 built-in patterns (deep-research, plan)
- Constraints: mutually exclusive with resumeFromRunId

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
- Constraints: background workflows run headless; use background false when a checkpoint needs foreground confirmation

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
- Constraints: floored and clamped to 0..3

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

<a id="tool-input-resumefromrunid"></a>
## resumeFromRunId

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `resumeFromRunId?: string`
- Constraints: resumes a previously unfinished run with the edited script
- Constraints: under the default prefix policy, unchanged positional agent calls replay from cache until the first changed, inserted, or never-completed call
- Constraints: always runs in the background

<a id="tool-input-resumemode"></a>
## resumeMode

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `resumeMode?: "prefix" \| "replay-completed" = "prefix"`
- Constraints: applies only together with resumeFromRunId
- Constraints: prefix: the first changed, new, or never-completed call and every later call re-run live
- Constraints: replay-completed: completed calls replay across a never-completed gap only when dispatched concurrently with the gap in one parallel() or pipeline(); a changed call still re-runs its whole suffix
- Constraints: an explicit choice persists on the run; later resumes keep it unless overridden
- Constraints: shared-store and filesystem results are not hash-checked and can replay stale across a gap

<a id="tool-input-forcelivefromcallid"></a>
## forceLiveFromCallId

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `forceLiveFromCallId?: string`
- Constraints: applies only together with resumeFromRunId
- Constraints: forces live execution from this callId (runId:callIndex) onward; earlier matching calls may still replay
- Constraints: mutually exclusive with forceLiveFromCheckpointId; not HITL attach
- Constraints: rejected while a checkpoint is waiting or resuming; finish HITL (attach+resume) or abort first
- Constraints: when this run's frame is force-live, nested workflow() children run fully live (no child journal replay)

<a id="tool-input-forcelivefromcheckpointid"></a>
## forceLiveFromCheckpointId

- Classification: `workflow-tool-input`
- Support: `supported`
- Signature: `forceLiveFromCheckpointId?: string`
- Constraints: applies only together with resumeFromRunId
- Constraints: forces live from a historical durable checkpoint anchor; never attaches a HITL response
- Constraints: mutually exclusive with forceLiveFromCallId
- Constraints: rejected while a checkpoint is waiting or resuming; finish HITL (attach+resume) or abort first
- Constraints: when this run's frame is force-live, nested workflow() children run fully live (no child journal replay)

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
- Constraints: its `tools` frontmatter (allowlist) and `disallowedTools` frontmatter (denylist) filter subagent-visible tools (applyToolPolicy: filter by allowlist first, then strip the denylist)
- Constraints: its `skills` frontmatter determines the allowlist of subagent-visible skills (FilteredSkillsLoader); [] means zero skills; call-site `agent({ skills })` overrides it
- Constraints: its `contextMode` frontmatter is `focused` (default: no host AGENTS.md / APPEND_SYSTEM.md) or `legacy`; call-site overrides it
- Constraints: `subagentSkillPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra skill directories are visible only to subagents; the main session does not scan them
- Constraints: `subagentExtensionPaths`-injected (configured in `~/.pi/workflows/settings.json`) extra extension packages are likewise visible only to subagents; the main-session loader does not load them
- Dynamic reference owner: `agent-registry`
- Item shape: `{ name: string; description?: string }`
- Future lookup connection: `loadAgentRegistry`
- Live values are not copied into static references.
