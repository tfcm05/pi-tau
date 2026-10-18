---
name: workflow-authoring
description: Guidance for writing, editing, reviewing, and debugging JavaScript workflow scripts for pi-dynamic-workflows. Load when authoring or modifying workflow scripts; not needed for merely running an existing workflow.
metadata:
  version: "2.1.0"
---

# Workflow authoring

Load this skill when the workflow's JavaScript code changes. Running an existing workflow needs no authoring reference. New orchestration is authored under `/plan` (then approve→workflow execute); with UI (or when hasUI is omitted), do not start inline `script` via the workflow tool — save then `name`, or go through `/plan`.

## Read on demand

Read only the parts the current task needs:

- **Write or edit:** start with [runtime](references/runtime.md). See [pattern selection](references/pattern-selection.md) for topology, [lifecycle](references/lifecycle.md) for limits or resume, and [focused recipes](references/focused-recipes.md) for concrete scenarios.
- **Helpers:** read [quality helpers](references/quality-helpers.md) only for `verify` or `judgePanel`, the [retry helper](references/retry-helper.md) only for `retry`, and [specialized helpers](references/specialized-helpers.md) only for `completenessCheck`, `loopUntilDry`, `gate`, `checkpoint`, or `waitForSignal`.
- **Review:** use the [review checklist](references/review.md), plus only the matching [quality](references/quality-helpers.md) or [specialized](references/specialized-helpers.md) helper contracts.
- **Debug:** use the [debugging map](references/debugging.md).
- **Selectors:** read [registry ownership](references/registry-ownership.md) before `model` / `tier` / phase models / `agentType`. Use environment-specific names only when the context supplies them. (`user_id` frontmatter and other agentType fields: same page.)
- **Exact lookup or porting:** start from the generated [capability index](references/capabilities.md); follow its exhaustive-facts pointers only when constraints or a support boundary is involved. When migrating scripts across installs, use [versions](references/versions.md).
- **Shared store:** parallel agents can exchange intermediate results directly with `store_put`/`store_get` instead of script-side collection; read [runtime](references/runtime.md) for semantics and concurrent-write limits.

## Invariants

- Start with the literal `export const meta = { name, description }`; declare phases as an array of `{ title }` objects you use, and enter every named phase.
- Call `agent()` at least once, give every call a short unique `label`, and explicitly return plain JSON data.
- Pair ordered results with stable work IDs before filtering. When one agent consumes another agent's selected results, include both the stable ID and the actual data in the downstream prompt. Recoverable failures return `null` after retries — treat `null` as missing coverage, keep a failure ledger, and never silently `filter(Boolean)` (or equivalent) before a downstream prompt.
- Keep fan-out size, loops, retries, agent count, and concurrency within what the task needs. Treat invocation-level token and time limits as user-chosen constraints, not precautionary defaults.
- Use `log()` for run-visible messages.
- Write plain JavaScript only — no import or filesystem modules. Pass nondeterminism through `args`; `Date.now()`, `Math.random()`, and no-argument `new Date()` are unavailable.