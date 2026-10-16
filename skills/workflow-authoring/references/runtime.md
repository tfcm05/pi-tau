# Runtime

## Script envelope

<a id="script-envelope"></a>

- A workflow script is a plain JavaScript module. The only legal export is the literal `export const meta = { name, description }`; the rest of the body runs inside an async function and no other `export` is allowed.
- Runs in a constrained VM on a dedicated `worker_threads` Worker (heap `resourceLimits`). Sync work capped at 1000ms. Unavailable: `import` / `require()`, filesystem modules, `Date.now()`, `Math.random()`, no-arg `new Date()`.
- Deterministic orchestrator only — not OS isolation or a security sandbox (`agent()` still gets host tools). Pass timestamps/randomness via `args`.
- If the journal sidecar fails to write, the run logs it. Resume only skips re-spending tokens when `journalStatus` is `complete`.
- `agent({ isolation: "worktree" })` throws (with `reason`) if the worktree cannot be created; it never silently shares the base cwd. `keepWorktree` defaults to `true` (keep under `.pi/worktrees/` for merge); set `false` to delete after the call.
- Complete runnable skeleton: [phased-budgets.js](../examples/phased-budgets.js).

## Runtime-provided API

| API | Purpose |
| --- | --- |
| `agent(prompt, opts)` | Ask a subagent to do one unit of work; returns structured results (see selectors and failure semantics below) |
| `parallel(thunks)` | Run multiple thunks concurrently (functions, not Promises); results come back in input order |
| `pipeline(items, ...stages)` | Each item passes through each stage sequentially while items run concurrently; every stage receives `(previousValue, originalItem, index)` |
| `workflow(savedNameOrScript, childArgs)` | Saved name, or an inline script body. Unknown names throw; built-ins are not resolved here. One level of nesting; shares limits and the shared store |
| `phase(title, opts)` | Mark entry into a named phase; `{ budget: N }` sets that phase's soft pre-call token gate |
| `log(message)` | Log messages visible in the run output |
| `args` / `cwd` / `process.cwd()` / `budget` | Input arguments, working directory, token/cost budget view (`total` / `spent()` / `remaining()` / `costTotal` / `spentCost()` / `remainingCost()`) |

## Topology

- **Independent parallel**: `parallel(items.map(i => () => agent(...)))`
- **Per-item pipeline**: `pipeline(items, ...stages)`
- **Whole-set synthesis**: use a barrier so all results are ready before synthesizing.

- Bound the count before fan-out; the script owns sorting, deduplication, identity, and boundary checks; agents own semantic work.
- Every agent call uses a short unique `label`.
- Retain stable work-unit IDs beside ordered results.

## Data and failure

- Consume structured fields from JavaScript only after a small plain JSON Schema validates them; synthesis should receive complete coverage and a failure ledger.
- Recoverable failures (timeout, connection error, empty output) return `null` after retries; unrecoverable failures (e.g. schema noncompliance, `HOST_GATE_FAILED`) throw directly.
- Treat `null` as "missing coverage": keep stable IDs + a failure ledger, and report gaps; do not silently `filter(Boolean)` (or drop nulls) before a downstream prompt.
- Soft budgets: `tokenBudget` is soft token cap (`tokenUsage.total`); `costBudget` is soft run-level cost cap (`tokenUsage.cost`). Both are pre-call gates; in-flight work may overrun. Scripts read spend via `budget.spent()` / `budget.spentCost()` (and matching `remaining*` / totals).
- `agent({ hostGate })` accepts a string or `{ command, timeoutMs?, cwd?, env? }` and runs a host shell check after success (not the quality helper `gate()`). Optional `cwd` must sit inside the sealed run root; `env` overlays `process.env` (sensitive keys rejected). Non-zero exit fails closed with `HOST_GATE_FAILED`. Journal replay skips re-running it.
- `agent({ maxCost })` is a soft per-call cost cap (same units as `costBudget`); checked after usage commit; overrun throws `COST_BUDGET_EXHAUSTED`.
- Complete semantic-retry skeleton with an accepted/feedback state machine: [bounded-semantic-retry.js](../examples/bounded-semantic-retry.js).

## Named threads

When the same subagent must receive follow-up questions while retaining the full conversation, use `agent(prompt, { thread: "implementer" })`, e.g. implementer, then independent reviewer, then implementer revision.

- Same-named threads must be reused serially; never put same-thread calls in the same `parallel()` batch.
- Nested workflows share the parent's thread namespace; a bare name like `implementer` re-enters the parent's session — usable deliberately for parent-to-child-to-parent handoff; prefix child-internal threads (e.g. `lint:implementer`) to keep independent children from silently joining parent threads.
- Later turns of the same thread may change `model`, `tier`, or `agentType`: conversation history is kept and the next turn runs with the newly resolved model, useful for mid-loop upgrades.
- Threads live only within the current uninterrupted workflow call, cannot use worktree isolation, and since thread results are not journaled, they restart from scratch on pause/resume.

## Selector precedence

`model` > `agentType`-bound model > `tier` > phase `model` > `metadata.model` > implicit medium > session default

## Isolation

`isolation: "worktree"` fails closed: if git cannot create the worktree, the call throws an unrecoverable error before the agent runs — it never falls back to the shared checkout. `isolation: false` opts out of an `agentType` worktree default.

## Agent-side shared store

- `store_put(key, value)` and `store_get(key)` are MCP tools injected into **every agent of a run** — they are **not** workflow-script APIs, and the script itself cannot call them. The store is created when a run starts and destroyed when it ends; nothing persists across runs.
- Parallel agents use it to exchange intermediate state without script-side coordination. Writes to the same key are **last-write-wins — no merge**: use distinct keys per agent, or converge through a dedicated synthesis agent.
- Nested `workflow()` inherits the parent run's store, so parent and child agents share the same namespace.
- Fail-closed limits: at most 10,000 keys, and each value ≤ 1,000,000 bytes after JSON serialization; exceeding either rejects the write with an error.
- Writes are journaled per agent (delta keyed by `${runId}:${callIndex}`) and replayed in call order on resume, so a paused/resumed run reconstructs shared state correctly even across parallel writers.
