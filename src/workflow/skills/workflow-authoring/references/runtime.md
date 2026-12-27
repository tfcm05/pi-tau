# Runtime

## Script envelope

<a id="script-envelope"></a>

- A workflow script is plain JavaScript in the pi-tau workflow script format, not a standalone JS module. The only legal export is the literal `export const meta = { name, description }`; the rest of the body runs inside an async function and no other `export` is allowed.
- By default it runs in a constrained VM on a dedicated `worker_threads` Worker (heap `resourceLimits`). Sync work capped at 1000ms. Unavailable: `import` / `require()`, filesystem modules, `Date.now()`, `Math.random()`, no-arg `new Date()`.
- Deterministic orchestrator only — not OS isolation or a security sandbox (`agent()` still gets host tools). Pass timestamps/randomness via `args`.
- A managed call releases its result only after the success checkpoint commits. A checkpoint write or ownership failure ends the run; it is not an ordinary call failure to retry or collect.
- `agent(prompt, { isolation: "worktree" })` throws (with `reason`) if the worktree cannot be created; it never silently shares the base cwd. `keepWorktree` defaults to `true` (keep under `.pi/worktrees/` for merge); set `false` to delete after the call.
- Complete runnable skeleton: [phased-budgets.js](../examples/phased-budgets.js).

## Runtime-provided API

| API | Purpose |
| --- | --- |
| `agent(prompt, opts)` | Ask a subagent to do one unit of work; returns structured results (see selectors and failure semantics below) |
| `parallel(thunks)` | Run thunks concurrently in input order. On the first failure, cancel the batch and wait for its active calls to settle before throwing. |
| `parallelSettled(thunks)` | Collect optional work in input order as `{ ok: true, value }` or `{ ok: false, error }`. Run-level failures are not collected. |
| `pipeline(items, ...stages)` | Each item passes through each stage sequentially while items run concurrently; every stage receives `(previousValue, originalItem, index)` |
| `workflow(savedNameOrScript, childArgs)` | Saved name, or an inline script body. Unknown names throw; built-ins are not resolved here. One level of nesting; shares limits and the shared store |
| `phase(title, opts)` | Use `await phase(title, opts)` to enter a named phase; `{ budget: N }` sets that phase's soft pre-call token gate |
| `log(message)` | Log messages visible in the run output |
| `args` / `cwd` / `process.cwd()` / `budget` | Input arguments, working directory, token/cost budget view (`total` / `spent()` / `remaining()` / `costTotal` / `spentCost()` / `remainingCost()`) |

## Topology

Named phases are optional. With `phases: ["Read", "Report"]` the first title is initially active. Use `await phase("Read")`, finish all work, then `await phase("Report")`. The runtime rejects out-of-order transitions, early completion and failed or unsettled work at a named boundary. A caught Agent failure or missing review vote still counts. For intentional partial success, omit named phases and inspect each `parallelSettled` result. Check business conditions explicitly: a successful call returning "missing input" does not stop progression.

- **Independent parallel**: `parallel(items.map(i => () => agent(...)))`
- **Per-item pipeline**: `pipeline(items, ...stages)`
- **Whole-set synthesis**: use a barrier so all results are ready before synthesizing.

- Bound the count before fan-out; the script owns sorting, deduplication, identity, and boundary checks; agents own semantic work.
- Every agent call uses a short unique `label`.
- Retain stable work-unit IDs beside ordered results.

## Data and failure

- Validate structured fields with a small JSON Schema. Keep stable IDs when forwarding results, and report coverage gaps if incomplete work is allowed.
- `agent()` throws a classified error after eligible retries are exhausted. Permanent failures are not retried. A fulfilled `null` is not a failure signal. Stopping an Agent parks its local call; it does not synthesize a `null` result.
- `parallelSettled()` reports local failures with `error.code`, `error.message`, and `error.origin`. Stopping a run, exhausting its budget, and integrity or ownership failures cannot be suppressed by collecting results.
- Soft budgets: `tokenBudget` is soft token cap (`tokenUsage.total`); `costBudget` is soft run-level cost cap (`tokenUsage.cost`). Both are pre-call gates; in-flight work may overrun. Scripts read spend via `budget.spent()` / `budget.spentCost()` (and matching `remaining*` / totals).
- `agent(prompt, { hostGate })` requests a command check before commitment, not the quality helper `gate()`. Managed runs require a suitable container tool backend and permission; independent gate `cwd` and `env` overrides are rejected. A failed gate throws `HOST_GATE_FAILED`. Do not assume `forceOnReplay` authorizes another command.
- `agent(prompt, { maxCost })` is a soft per-call cost cap (same units as `costBudget`); checked after usage commit; overrun throws `COST_BUDGET_EXHAUSTED`.
- Complete semantic-retry skeleton with an accepted/feedback state machine: [bounded-semantic-retry.js](../examples/bounded-semantic-retry.js).

## Named threads

When the same subagent must receive follow-up questions while retaining the full conversation, use `agent(prompt, { thread: "implementer" })`, e.g. implementer, then independent reviewer, then implementer revision.

- Same-named threads must be reused serially; never put same-thread calls in the same `parallel()` batch.
- Nested workflows share the parent's thread namespace; a bare name like `implementer` re-enters the parent's session — usable deliberately for parent-to-child-to-parent handoff; prefix child-internal threads (e.g. `lint:implementer`) to keep independent children from silently joining parent threads.
- Later turns of the same thread may change `model`, `tier`, or `agentType`: conversation history is kept and the next turn runs with the newly resolved model, useful for mid-loop upgrades.
- Threads live only within the current uninterrupted workflow call and cannot use worktree isolation. A thread turn's checkpoint records its outcome, but does not substitute for live session history on `reattach`.

## Selector precedence

`model` > `agentType`-bound model > `tier` > phase `model` > `metadata.model` > implicit medium > session default. With `inheritMainModel: true`, untagged calls prefer the main model instead of implicit medium.

## Isolation

`isolation: "worktree"` fails closed: if git cannot create the worktree, the call throws an error before the agent runs — it never falls back to the shared checkout. `isolation: false` opts out of an `agentType` worktree default.

## Agent-side shared store

- `store_put(key, value)` and `store_get(key)` are injected agent tools, not workflow-script APIs. Nested workflows share the same run-local Store.
- An attempt sees its own staged writes. Other calls see a write only after the writer commits successfully. Do not use a staged value to signal a sibling that is still running; sequence producer and consumer calls instead.
- Use distinct keys for independent agents. A concurrent change to a key that the attempt already read or staged rejects the commit with `STORE_CONFLICT`; there is no last-write-wins merge.
- The Store has at most 10,000 keys and a 1,000,000-byte limit per value. The entire success checkpoint must fit within 8 MiB. `reattach` reconstructs committed values from matching checkpoints and verifies their Store preconditions before publishing them.
