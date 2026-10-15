# Debugging

## Problem, likely cause, and check

| Problem | Likely cause | Check |
| --- | --- | --- |
| No output or returns `undefined` | No `agent()` call, or no explicit return of plain JSON data | [runtime](runtime.md#script-envelope) |
| Script did not run | `meta` is not the first statement, or `meta` is not a literal (concatenation/interpolation used) | [runtime](runtime.md#script-envelope) |
| `agent` is undefined | Script uses `import`/`require` or an export other than the literal `meta`, and the sandbox rejects it | [runtime](runtime.md#script-envelope) |
| Some agent returns `null` | Recoverable failure still failed after retries (timeout, connection error, empty output); check provider stability | [lifecycle](lifecycle.md) |
| Wrong order | `parallel` got Promises instead of functions, or synthesis needing a barrier was written into the concurrent section | [runtime](runtime.md#topology) |
| Duplicate/missing results | Stable IDs not retained before filtering, or sort/dedup logic missing on the JavaScript side | [pattern selection](pattern-selection.md) |
| Token overspend | No `tokenBudget` or phase `budget`, or the budget is soft and in-flight work overshoots | [lifecycle](lifecycle.md#bounds-and-budget) |
| Stuck/very slow | Concurrency too high or too low; stages that should run in parallel were placed inside `pipeline` | [runtime](runtime.md#topology) |
| Inconsistent resume | Call order changed inside the unchanged prefix; resume replays only the longest unchanged prefix | [lifecycle](lifecycle.md#resume) |
| No checkpoint prompt | Background run (headless returns `default`), or the host UI lacks `confirm`/`input`/`select` for that `kind` | [lifecycle](lifecycle.md#checkpoints) |
| `waitForSignal` never resolves | No `/workflows signal` / `workflow_control` signal, wrong name, run not running/paused, or process restarted (bus is in-memory) | [lifecycle](lifecycle.md#signals-waitforsignal) |
| Model is not the expected one | Explicit selectors (`model`/`agentType`/`tier`/phase `model`) throw on unavailable models; only implicit medium degrades to the session default | [runtime](runtime.md#selector-precedence) |
| Nested workflow misbehaves | Nesting exceeded one level, or it relied on the parent run's resume journal (nesting does not share the journal) | [lifecycle](lifecycle.md#nesting) |

## Debugging procedure

1. Confirm the script is **literal meta first + plain JS**, with no illegal exports/imports
2. Use `log()` to print key node inputs, result IDs, and failure values (handle `null` explicitly)
3. Narrow down step by step: verify prompt and schema with a single `agent()` first, then add `parallel`/`pipeline` topology
4. Check selector precedence: explicit selectors throw `MODEL_NOT_FOUND` on resolution failure (message names the source); only implicit medium degrades
5. Check lifecycle: retries, loops, concurrency, timeout, and token budget each bounded; budgets are soft and in-flight work may overshoot
6. When resume semantics matter, keep the lexical call order of the unchanged prefix stable, then edit later calls
