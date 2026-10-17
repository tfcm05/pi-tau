# Lifecycle, limits, and resume

## Bounds and budget

- `budget` exposes `total`, `spent()`, `remaining()`, `costTotal`, `spentCost()`, `remainingCost()` — a frozen view of the shared soft token and cost accounting (`total`/`spent`/`remaining` ↔ `tokenUsage.total`; `costTotal`/`spentCost`/`remainingCost` ↔ `tokenUsage.cost`, same units as the provider); spend books only after an agent finishes, so in-flight work can overshoot.
- `phase('Name', { budget: N })` sets a phase's soft pre-call token gate: once reached it blocks later `agent()` calls without interrupting already-concurrent ones.
- Keep fan-out size, loop rounds, retries, agent count, concurrency, timeout, and token spend within what the task needs.
- Tool-level `tokenBudget` is a soft spending cap (must be proposed by the user; do not set it yourself). `maxAgents` default 1000 is a safety cap, not a target.
- `maxAgents` counts every logical `agent()` call in the shared run tree: direct, nested, and quality-helper expansions (`verify` reviewers, `judgePanel` valid candidates × judges, `completenessCheck` reviews) each count as 1.
- Agent execution retries do not occupy extra slots; planned `agent()` calls inside `retry()`/`gate()`/`loopUntilDry()` callbacks count as usual.
- Quality helpers precheck only their known expansion up front; they do not infer arbitrary data-dependent callbacks.
- Complete budget-tracked run with phases, a soft token gate, and a returned ledger: [phased-budgets.js](../examples/phased-budgets.js).

## Checkpoints

- Foreground + UI: `checkpoint` shows a dialog by `kind` — `confirm`, `input`, or `select` (`choices`).
- Background / no UI is headless: default `headless` is `"abort"` (throws). Only `headless: "default"` **with an explicit `default`** returns that value — never silent `true`.
- `timeoutMs` is handed to the dialog itself (Pi shows a countdown, then auto-closes). Cancel, timeout, missing primitive (`ui.input`/`ui.select`), or empty `choices` use explicit `default` if set; otherwise abort (fail-closed). `confirm` returning `false` is a valid decline, not absence.
- A `checkpoint` consumes one agent slot and no tokens.

## Signals (`waitForSignal`)

- Script: `await waitForSignal(name, { timeoutMs? })`. Delivery: `/workflows signal` or `workflow_control` `signal`.
- In-process per `runId` only — **not** Pi `waitForEvent`, not durable across hosts or process restarts.
- Control path requires the run to exist and be `running` or `paused`; unknown ids do not allocate a bus.

## Retry and recoverable failure

- Recoverable failures (timeout, connection failure, empty output) retry per the retry count, then return `null`; unrecoverable failures (e.g. schema noncompliance) throw directly.
- Per-agent retries override the call-level retry setting; the retry count is floored and clamped to 0..3.
- In-script `retry()` (semantic retry) and runtime retries are separate layers; bound each independently.
- Complete semantic-retry loop with an accepted/feedback state machine: [bounded-semantic-retry.js](../examples/bounded-semantic-retry.js).

## Resume

- `resumeFromRunId` resumes a previously unfinished run with the edited script, always in the background. Navigator **Fork-from-journal** (`f`) is this path with `prefix` — not Pi `ctx.fork`. If a capsule pinned `scriptSha256` and the script drifted, UI confirms; headless fails closed.
- Default `resumeMode` is `prefix`: only the **longest unchanged prefix** replays. The first changed, inserted, or never-completed call and everything after it execute live.
- `replay-completed` also replays a completed call across a never-completed gap when both were dispatched in the same `parallel()` or `pipeline()` window. A changed call still re-runs its suffix. Calls made after an `await` still re-run.
- A nested `workflow()` keeps the parent journal only while that boundary has not been crossed at the call.
- Calls match positionally — keep call order in the unchanged prefix stable for deterministic resume.

## Auto-resume after a provider usage-limit pause

- When a run hits a provider quota/usage limit it is **paused, not failed**. While the run's `autoResume` is not disabled, the usage-limit scheduler resumes it automatically: default up to 5 attempts, exponential backoff starting at 1 minute, parsing the provider's reset hint (e.g. "resets in ~3h") and capped at 6 hours.
- Manual resume via `/workflows` resets the backoff counter; a run that exhausts its attempts stays paused for manual resume.

## Run completion and outstanding work

- A run does **not** return while `agent()` calls it started are still in flight: it drains them first, logging `waiting for N outstanding agent() call(s) to settle before this run completes`.
- Draining is bounded. Normally the run waits up to 5 minutes; once the run is **aborted** that window tightens to about 10 seconds. On timeout it logs `drain timeout (...); abandoning N in-flight agent() call(s)` and abandons them so the run can reach a terminal state instead of hanging forever.
- Abandoned calls are still accounted: their terminal token usage is committed to the run total, and — because the script's `agent()` promises never settle — no further runtime callbacks from them reach your script. If your script holds its own background promise that outlives the run, it is orphaned; do not rely on it for cleanup.
- Practical consequence: finish work inside `agent()` calls rather than in detached promises you never await, since a detached promise is exactly what the drain has to give up on.

## Serialization

- Return values and data passed across agents must be plain JSON-serializable: do not return functions, Promises, cyclic objects, BigInts, or runtime handles.

## Nesting

- Nesting is limited to one level; nested workflows share the parent run's concurrency limits, counters, token accounting, and the shared store.
