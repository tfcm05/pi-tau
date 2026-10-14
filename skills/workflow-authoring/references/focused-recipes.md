# Focused recipes

Each recipe points to a complete runnable script under examples/. When you need a scenario, open the matching example directly and copy its structure.

| Scenario | Description | Example |
| --- | --- | --- |
| Phased budgets | Control per-phase token spend with `phase('Name', { budget: N })` | `examples/phased-budgets.js` |
| Saved workflows | Reuse a saved script inline with `await workflow(savedName, childArgs)` | `examples/saved-nested-workflows.js` |
| Semantic retry | Bounded re-attempt of a business condition with `retry()` | `examples/bounded-semantic-retry.js` |
| Validator feedback | Iterate on validator feedback with `gate()` | `examples/validated-gate.js` |
| Structured fields | Declare a plain JSON Schema first, then let JavaScript consume structured fields | `examples/structured-output.js` |
| Defensive text parsing | Defensively parse free-text results and ledger failures | `examples/defensive-json-parsing.js` |