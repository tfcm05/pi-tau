# Debugging

## Problem, likely cause, and check

| Problem | Likely cause | Check |
| --- | --- | --- |
| No output or returns `undefined` | No `agent()` call, or no explicit return of plain JSON data | [runtime](runtime.md#script-envelope) |
| Script did not run | `meta` is not the first statement, or `meta` is not a literal (concatenation/interpolation used) | [runtime](runtime.md#script-envelope) |
| `agent` is undefined | Script uses `import`/`require` or an export other than the literal `meta`, and the sandbox rejects it | [runtime](runtime.md#script-envelope) |
| `agent()` throws after retries | Check `error.code` and per-call diagnostics (e.g. timeout, connection error, empty output); use `parallelSettled()` for optional work | [runtime](runtime.md#data-and-failure) |
| Wrong order | `parallel` got Promises instead of functions, or synthesis needing a barrier was written into the concurrent section | [runtime](runtime.md#topology) |
| Duplicate/missing results | Stable IDs not retained before filtering, or sort/dedup logic missing on the JavaScript side | [pattern selection](pattern-selection.md) |
| Token overspend | No `tokenBudget` or phase `budget`, or the budget is soft and in-flight work overshoots | [lifecycle](lifecycle.md#bounds-and-budget) |
| Stuck/very slow | Concurrency too high or too low; stages that should run in parallel were placed inside `pipeline` | [runtime](runtime.md#topology) |
| A stage will not advance | Await every phase and call. A failed call or missing review vote still blocks a named phase even if the script catches it. | [runtime](runtime.md#topology) |
| Recovery refused | Check the run ID, generation, ownership, stop reason and possible external effects. Do not retry by starting a replacement run. | [lifecycle](lifecycle.md#stop-and-recover) |
| Model is not the expected one | Check explicit selectors and the host's main-model inheritance setting | [runtime](runtime.md#selector-precedence) |
| Nested workflow misbehaves | Check the one-level limit, saved name and shared resources | [lifecycle](lifecycle.md#nesting) |
| Only the current agent shows | Later calls are dispatched lazily. Literal labels can help the panel predict planned work, not prove it ran. | [pattern selection](pattern-selection.md) |
| Required input missing | Report it to the main session; do not try to prompt from a script or subagent | [runtime](runtime.md#data-and-failure) |
| A specific Agent node is unavailable | Verify persistence, run generation, session identity and eligible history. Do not guess by text or leaf. | [lifecycle](lifecycle.md#reattach) |

## Debugging procedure

1. Confirm the script is **literal meta first + plain JS**, with no illegal exports/imports
2. Use `log()` to print work IDs and error codes; do not log credentials or full sensitive prompts.
3. Narrow down step by step: verify prompt and schema with a single `agent()` first, then add `parallel`/`pipeline` topology
4. Check selector precedence: explicit selectors throw `MODEL_NOT_FOUND` on resolution failure (message names the source); only implicit medium degrades
5. Check lifecycle: retries, loops, concurrency, timeout, and token budget each bounded; budgets are soft and in-flight work may overshoot
6. When replay semantics matter, keep the stored definition, inputs and call order stable; use explicit rerun controls for new work
