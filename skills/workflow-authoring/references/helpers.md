# Helper reference index

Use a helper only when it matches the task policy. Keep work IDs outside helper results — helpers may drop failed agents.

Runtime `agentRetries` redo transport failures; `retry()` / `gate()` are new semantic attempts. Bound both; ledger exhaustion.

## When to use which helper

| Need | Helper | Page |
| --- | --- | --- |
| Truth-check a single result (real or not?) | `verify` | [quality helpers](quality-helpers.md) |
| Score multiple candidates, pick the best | `judgePanel` | [quality helpers](quality-helpers.md) |
| Retry one call until a business condition passes (semantic) | `retry` | [retry helper](retry-helper.md) |
| Check whether all sub-tasks are covered | `completenessCheck` | [specialized helpers](specialized-helpers.md) |
| Keep producing until no new items appear | `loopUntilDry` | [specialized helpers](specialized-helpers.md) |
| Iterate with a validator that gives feedback | `gate` | [specialized helpers](specialized-helpers.md) |
| Pause for user confirmation or input | `checkpoint` | [specialized helpers](specialized-helpers.md) |
| Wait for an in-process run signal | `waitForSignal` | [specialized helpers](specialized-helpers.md) |

## Navigation

- Runtime constraints and API: [runtime](runtime.md)
- Orchestration topology: [pattern selection](pattern-selection.md)
- Lifecycle, budgets, resume: [lifecycle](lifecycle.md)
- Recipes for concrete scenarios: [focused recipes](focused-recipes.md)
- Review a script: [review checklist](review.md)
- Debug problems: [debugging](debugging.md)
- Model routing and agentType: [registry ownership](registry-ownership.md)
- Version consistency: [versions](versions.md)
- Exact signatures and defaults: [capability index](capabilities.md)
