# Pattern selection

## Dependency shape and recommended structure

<a id="fan-out-and-synthesize"></a>

| Dependency shape | Recommended structure | Key constraint | Example |
| --- | --- | --- | --- |
| Classify then act (classify-and-act) | One agent classifies/plans, then branches run in parallel | Classifier output must be deterministic; branches must be independent | [Adapt](../examples/classify-and-act.js) |
| Fan out and synthesize (fan-out-and-synthesize) | `parallel` dispatches independent work, then one agent synthesizes after a barrier | Synthesis must wait for **all** results; never synthesize inside the concurrent section | [Adapt](../examples/fan-out-and-synthesize.js) |
| Adversarial verification (adversarial-verification) | Generate, then skeptical reviewers cross-check item by item | Reviewers must see the original evidence, not just the claim | [Adapt](../examples/adversarial-verification.js) |
| Generate and filter (generate-and-filter) | Batch generate, then `verify`/judge filters keep only passing items | Stable IDs must be retained before filtering; JavaScript owns dedup | [Adapt](../examples/generate-and-filter.js) |
| Tournament (tournament) | Multiple candidates, then `judgePanel` pairs/groups compare and pick the best | Pairing strategy affects cost; fewer pairs = less thorough | [Adapt](../examples/tournament.js) |
| Loop until done (loop-until-done) | `loopUntilDry` or `gate` iterates until the condition is met | Must have a dry condition or max-iteration cap to prevent infinite loops | [Adapt](../examples/loop-until-done.js) |
| Sequential hand-off (each step consumes the previous result) | Top-level `await agent(...)` per step, one after another | Only the current step runs; later calls cannot be dispatched early. Keep `label` literal so the panel can still list them as planned rows | — |

## Division of responsibilities

- **JavaScript owns**: enumeration, identity, ordering, deduplication, boundary checks, failure ledgers
- **Agents own**: semantic work — understanding, judging, generating, synthesizing
- Before filtering, pair ordered results with stable work-unit IDs; when one agent consumes another agent's selected results, include both the stable ID and the actual data in the downstream prompt

## When to use which

- Task splits into independent chunks: `parallel`
- Every chunk passes through the same step sequence and chunks can run concurrently: `pipeline`
- Each step consumes the previous step's output: a top-level `await` chain. This is a correctness requirement, not a style choice — `parallel` cannot express it. While it runs only the current step is an active row; the remaining calls still show as planned rows when their `label` is a string literal.
- Needs quality gating: `verify` (truth judgment) or `judgePanel` (multi-candidate scoring)
- Needs conditional retries: `retry` (retry one call) or `gate` (iteration with validator feedback)
- Needs sustained production until dry: `loopUntilDry`
