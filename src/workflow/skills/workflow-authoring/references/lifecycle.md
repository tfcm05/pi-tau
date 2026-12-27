# Lifecycle, limits, and recovery

## Bounds and budget

- `budget` exposes `total`, `spent()`, `remaining()`, `costTotal`, `spentCost()`, `remainingCost()` — a frozen view of the shared soft token and cost accounting (`total`/`spent`/`remaining` ↔ `tokenUsage.total`; `costTotal`/`spentCost`/`remainingCost` ↔ `tokenUsage.cost`, same units as the provider); spend books only after an agent finishes, so in-flight work can overshoot.
- `phase('Name', { budget: N })` sets a phase's soft pre-call token gate: once reached it blocks later `agent()` calls without interrupting already-concurrent ones.
- Keep fan-out size, loop rounds, retries, agent count, concurrency, timeout, and token spend within what the task needs.
- Tool-level `tokenBudget` is a soft spending cap (must be proposed by the user; do not set it yourself). `maxAgents` default 1000 is a safety cap, not a target.
- `maxAgents` counts every logical `agent()` call in the shared run tree: direct, nested, and quality-helper expansions (`verify` reviewers, `judgePanel` valid candidates × judges, `completenessCheck` reviews) each count as 1.
- Agent execution retries do not occupy extra slots; planned `agent()` calls inside `retry()`/`gate()`/`loopUntilDry()` callbacks count as usual.
- Quality helpers precheck only their known expansion up front; they do not infer arbitrary data-dependent callbacks.
- Complete budget-tracked run with phases, a soft token gate, and a returned ledger: [phased-budgets.js](../examples/phased-budgets.js).

## Retry and failure propagation

- In managed runs, timeouts, transient connection failures and empty output do not authorize retrying an attempt that may have started. `agentRetries` is a limit, not permission to repeat external work. Subscription quota exhaustion can trigger an automated reattach only when a reset time can be interpreted.
- Per-agent `retries` override invocation-level `agentRetries`; runtime retries are capped at 3.
- In-script `retry()` (semantic retry) and runtime retries are separate layers; bound each independently.
- Complete semantic-retry loop with an accepted/feedback state machine: [bounded-semantic-retry.js](../examples/bounded-semantic-retry.js).

## Stop and recover

- In an ordinary session, use `workflow_control` with `action: "status"` and the canonical `runId`. For a failed run, request `{"action":"recover","runId":"…"}` only when resuming is appropriate. This same-run tool request requires proof that incomplete work can be resumed safely; it cannot clear a manual stop. A Goal neither restricts `workflow_control` nor binds a run: leave interactive recovery decisions to the user.
- Run-level `stop` retains progress and cancels automatic quota wake-up. The stored state is normally `detached` with reason `manual_stop`; a pending recovery-confirmation reason can be retained instead. Explicit recovery uses `workflow_control` with `action: "recover"`. A run still settling is not ready for takeover.
- For a single local Agent, `stop` / `recover` with `scope: "agent"` and `callId` park or wake the call in place. The run remains `running`; parking can interrupt an attempt and retains its concurrency slot. A wake does not authorize repeating an external operation. A `callId` **without** that scope on recovery requests a rerun cut instead.
- Inspect `details.operation.kind` on lifecycle responses: `accepted`, `confirmation-required`, `rejected` or `fault`. Acceptance is not successful completion. After an unknown commit outcome, check the record before acting again.

## Inspecting leftovers

- Retained isolated worktrees belong to the worktree module, not to the run record. Use the `worktree` tool (or `/worktree`) with `action: "list"` to see them: id, state, owner (run/call/label), and whether each is deletable or mergeable. Only a tree created through the module (recorded in `.pi/worktrees/<id>.json`), whose creating call has finished (`kept`), and whose path and branch still match the current Git registration can be `prune`d or `merge`d. A tree created by hand or still in use is listed but stays read-only. `merge` merges the given `pi/wf/*` branches into the current branch with `--no-ff` and does not clean up trees; `prune` is a separate step.

## Reattach

- A Workflow record, a child Pi transcript and a main-session Goal are distinct. The run stores committed results even without child transcripts. The optional `persistAgentSessions` setting writes transcripts to the pi-tau project's `agent-sessions/`, not Pi's main session picker. Only verified Agent calls can be selected for recovery; a transcript is not proof of execution, authority or rollback.
- The `workflow` tool's `reattachFromRunId` rebuilds from the stored definition in the background. Omit `name`; changed scripts or global arguments are rejected on plain reattachment. A verified prefix may replay without charging those Agent calls again. A verified same-phase synchronous batch can also reuse completed siblings across an undispatched gap. Changed traces, nested work, shared state or missing evidence can prevent such reuse.
- To deliberately rerun, use `workflow_control` with `action: "recover"` plus `fromStart: true` or a recorded `callId`, and optionally `destination: "new"`. `destination: "new"` starts a separate run; without `fromStart`, it can import a proven prefix. A new run does not isolate past effects.
- Re-execution can repeat work. Do not substitute a fresh run to bypass a refusal. If `pauseReason` is `recovery_confirmation`, inspect the affected scope and obtain a real user decision. A cut can widen to the whole root. Unsettled dispatches without receipts may block even a confirmed rerun. Neither a budget nor a recorded child session permits retrying unknown effects.

## Auto-reattach after a provider usage-limit pause

- Confirmed subscription quota exhaustion can detach the run. If enabled and the reset hint is interpretable, the scheduler can request a rebuild after the hinted reset (by default up to 5 attempts with exponential backoff). It cannot override stop, a changed generation, or exhausted budget. A reset is not a rerun confirmation.
- Missing reset evidence or exhausted attempts leave a detached run for a manual request.

## Run completion and outstanding work

- Await every call. The runtime bounds settlement of outstanding work; a named phase rejects outstanding work at its boundary.
- Settling is bounded. Normally the run waits up to 5 minutes; once the run is **aborted** that window tightens to about 10 seconds. On timeout it logs `等待在途调用收尾超时（…）；放弃 N 个在途 agent() 调用` ("settle wait timed out; abandoning N in-flight agent() calls") and abandons them so the run can reach a terminal state instead of hanging forever.
- A managed run retains its execution lease while known runners are still active after that timeout. Status exposes `settlementBlocked` and the pending call count; a rebuild or deletion can be rejected as `SETTLING`. The timeout ends the wait for presentation, not ownership of active work.
- Settlement records known usage and can use an estimate when the runner cannot report a final count. Timing out the script's wait is not proof of a final bill or of external cleanup.
- Practical consequence: finish work inside `agent()` calls rather than in detached promises you never await, since a detached promise is exactly what the run has to give up on when it settles.

## Serialization

- Return values and data passed across agents must be plain JSON-serializable: do not return functions, Promises, cyclic objects, BigInts, or runtime handles.

## Nesting

- Nesting is limited to one level; nested workflows share the parent run's concurrency limits, counters, token accounting, and the shared store.
