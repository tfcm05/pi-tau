# Workflow review checklist

Review **author-visible behavior**, not formatting preferences. When behavior depends on a quality or control combinator, consult the exact contract of the matching helper ([quality](quality-helpers.md) or [specialized](specialized-helpers.md)) before correcting the script.

## Envelope and contract

- Is literal `export const meta` the first statement, with a short unique name and a useful description?
- Are only used phases declared, and does each named phase begin at the intended boundary?
- Does the script call `agent()` at least once and explicitly return JSON-serializable data?
- Are imports and nondeterministic APIs absent?

## Topology and identity

- Does topology match the dependencies: thunks for independent parallel work, stages for per-item pipelines, a barrier before whole-set synthesis?
- Is cardinality bounded before fan-out?
- Is every agent label short and unique?
- Are stable work-unit IDs retained beside ordered results?
- Are failed/null identities recorded before any filtering (no silent `filter(Boolean)` before downstream prompts)?
- If `hostGate` is used: is it a string or `{ command, timeoutMs?, cwd?, env? }` (not confused with quality `gate()`), and is failure treated as hard stop?
- If `maxCost` is set on an agent: is the soft overrun path (`COST_BUDGET_EXHAUSTED`) acceptable for that call?

## Data and routing

- Does JavaScript consume structured fields only after a small plain JSON Schema validates them?
- Does synthesis receive complete coverage and the failure ledger?
- Are `model`, `tier`, and `agentType` used per selector priority?
- Did every nonstandard route or agent type come from context with a name and purpose?

## Lifecycle

- Are runtime retries and semantic retries separately bounded?
- Are loops, agents, concurrency, timeout, and token spend appropriately bounded?
- Are budget claims honest about soft gates and in-flight overshoot?
- Do checkpoints use the right `kind` (confirm/input/select) with a sane `default` for headless runs?
- Does nesting stay one level, accounting for shared limits/store?
- Is lexical call order stable under resume?

## Compatibility and publication

- Does new code use `log()` for run-visible messages?
- Is compatibility behavior clearly distinguished from supported authoring behavior and the VM substrate?
- Do package, skill, and generated contract versions match?
- Do all relative links resolve inside the publishable package?

Use [lifecycle](lifecycle.md) for lifecycle reasoning. Open the compact [capability index](capabilities.md) only when the review turns on a disputed signature, default, support boundary, or installed version; follow its exhaustive-facts pointer only when the index is insufficient.