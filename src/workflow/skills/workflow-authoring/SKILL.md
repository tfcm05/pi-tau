---
name: workflow-authoring
description: Guidance for writing, editing, reviewing, and debugging JavaScript workflow scripts for pi-tau. Load when authoring or modifying workflow scripts; not needed for merely running an existing workflow.
metadata:
  version: "2.2.0"
---

# Workflow authoring

Load this skill when writing or changing Workflow JavaScript. The `workflow` tool is an ordinary tool: a main Agent can call it directly with `script` (kept with the run record), or with `name` to run a saved or built-in workflow — during a Goal or not, it is the same call. Permission comes from the `permission/rules` rule groups, not from the Goal: check what your group allows before writing a script that needs extra tools, network or shell. If a check matters, actually run it; a file read is not a passing test.

`saved/` holds published reusable Workflow definitions. A file placed there manually is not a named workflow: it does not resolve by `name`, does not shadow a built-in, and gets no slash command. A save action publishes a definition: use `workflow_control` with `action: "save"`. Keeping a draft as a reusable definition is the user's decision.

## Read on demand

Read only the parts the current task needs:

- **Write or edit:** start with [runtime](references/runtime.md). See [pattern selection](references/pattern-selection.md) for topology, [lifecycle](references/lifecycle.md) for limits or recovery, and [focused recipes](references/focused-recipes.md) for concrete scenarios.
- **Helpers:** read [quality helpers](references/quality-helpers.md) only for `verify` or `judgePanel`, the [retry helper](references/retry-helper.md) only for `retry`, and [specialized helpers](references/specialized-helpers.md) only for `completenessCheck`, `loopUntilDry`, or `gate`.
- **Review:** use the [review checklist](references/review.md), plus only the matching [quality](references/quality-helpers.md) or [specialized](references/specialized-helpers.md) helper contracts.
- **Debug:** use the [debugging map](references/debugging.md).
- **Selectors:** read [registry ownership](references/registry-ownership.md) before `model` / `tier` / phase models / `agentType`. Use environment-specific names only when the context supplies them. (`user_id` frontmatter and other agentType fields: same page.)
- **Exact lookup or porting:** start from the generated [capability index](references/capabilities.md); follow its exhaustive-facts pointers only when constraints or a support boundary is involved. When migrating scripts across installs, use [versions](references/versions.md).
- **Shared store:** when available, agents exchange committed values via `store_put`/`store_get`; use explicit dependencies for handoffs. See [runtime](references/runtime.md) for visibility and write conflicts.

## Invariants

- Workflow scripts and child Agents cannot prompt users directly. Treat missing inputs as data to report to the main session. Validate required outputs before entering the next phase; a fulfilled child call returning “missing input” does not fail the phase by itself.

- Start with literal metadata, e.g. `export const meta = { name: 'review', description: 'Review inputs' };`. Named phases are optional. For strict stages, declare unique titles in `meta.phases` and use `await phase('Title')` in order. Settle each stage before the next; failed work or a missing reviewer vote blocks progression even when caught.
- Call `agent()` at least once, give every call a short unique `label`, and explicitly return plain JSON data.
- Pair ordered results with stable work IDs. Pass both ID and actual data to downstream agents. Failed calls throw; retry limits do not authorize repeating a possibly started attempt. For optional work with tolerated failures, omit named phases, collect local failures with `parallelSettled()` and report gaps. It cannot suppress a run-level failure.
- Keep fan-out size, loops, retries, agent count, and concurrency within what the task needs. Treat invocation-level token and time limits as user-chosen constraints, not precautionary defaults.
- Use `log()` for run-visible messages.
- Write plain JavaScript only — no import or filesystem modules. Pass nondeterminism through `args`; `Date.now()`, `Math.random()`, and no-argument `new Date()` are unavailable.
