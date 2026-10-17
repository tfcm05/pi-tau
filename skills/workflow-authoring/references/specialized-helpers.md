# Specialized helpers

## completenessCheck

Check whether task results are complete and return missing items:

```js
const verdict = await completenessCheck(taskArgs, results);
// returns { complete: boolean, missing?: string[] } | null (recoverable null on review failure)
```

- Consumes 1 logical agent call with a capacity precheck; external pause/stop abort takes priority and the review does not start. Only the **first 4,000 characters** of the serialized result evidence go to the reviewer; chunk or summarize large evidence before relying on this advisory verdict.

## loopUntilDry

Keep producing until dry (or the cap is reached):

```js
const items = await loopUntilDry({
  round: async (roundIndex) => { /* return a batch of results */ },
  key: (item) => item.id,          // dedup key (default JSON.stringify)
  consecutiveEmpty: 2,             // consecutive empty rounds threshold (default 2)
  maxRounds: 50,                   // max rounds (default 50)
});
```

- `roundIndex` starts at 0; a round that is `null`, non-array, or has only duplicates counts as empty
- On token-budget or agent-cap exhaustion it returns the accumulated partial array without throwing
- The return value does not state the termination reason (dry / max rounds / capacity) — record it in the script when you need it

## gate

Iterative retry with validator feedback (quality helper — **not** `agent({ hostGate })`):

```js
const outcome = await gate(
  async (feedback, attempt) => { /* redo based on feedback */ },
  async (value) => ({ ok: value.ok, feedback: value.reason }),  // validator
  { attempts: 3 },
);
// returns { ok: boolean, value: unknown, attempts: number }
```

- On the first thunk call `feedback` is `undefined`, then it is the previous validator's feedback string
- Thunk `attempt` starts at 0; the returned `attempts` starts at 1
- The value is accepted when the validator returns `{ ok: true }`; **bare booleans are not accepted**
- On exhaustion it returns `{ ok: false, value: last value, attempts: cap }`

## checkpoint

Ask the user for confirmation, free text, or a single choice (foreground runs):

```js
await checkpoint("Continue?", { default: true, kind: "confirm" });
await checkpoint("Branch name?", { kind: "input", default: "" }); // explicit default required if cancel/timeout must not abort
await checkpoint("Target?", { kind: "select", choices: ["staging", "prod"], default: "staging" });
```

- `kind` picks the dialog: `confirm` (default), `input` (free text), `select` (one of `choices`). Headless default is `"abort"`; cancel / timeout / missing primitive / empty `choices` use explicit `default` or abort — never silent `true`. For `confirm`, `false` is a real decline (not cancel); dismiss/timeout without `default` aborts. Prefer setting `default` when a headless or dismissible path must continue.
- Consumes one agent slot and no tokens

### Durable checkpoints (controller-attached responses)

The object overload suspends the run until a **controller** (not the script) attaches a
JSON response for that exact `checkpointId` — useful for human approval, or for a step
that must wait on something outside the run:

```js
const decision = await checkpoint({
  kind: "approve",                        // open identifier; the script chooses the vocabulary
  checkpointId: "push-branch-1",          // stable and unique
  payload: { branch, head },              // lossless JSON
});
// The controller attaches, then resumes; `decision` is the attached JSON value.
```

The host flow is two separate calls:

```js
await manager.attachCheckpointResponse(runId, "push-branch-1", response);
await manager.resume(runId, { checkpointId: "push-branch-1" });
```

- Attachment is durable on its own: it is written to disk before it resolves, so the response survives a process restart. **Attachment alone does not restart execution** — `resume` is what continues the run.
- Only the exact `checkpointId` is accepted; a response for a different ID from the same run is rejected as stale. A second, *differing* response for an ID that already has one is rejected as conflicting; re-sending the identical response is idempotent.
- `resume` requires the exact `checkpointId`; it refuses when the point has an unresolved state and no ID is given. The response is journaled before the script continues, so a later replay returns the same value.
- An unreplied checkpoint is a **run-level pause**, so a script must not catch the suspension to do other work — the pause holds inside helpers too.
- This overload needs no foreground UI (unlike the dialog forms above), and it neither displays a confirmation nor grants permission to perform external actions.

## waitForSignal

Block the script until a matching signal is delivered for **this run** in the same host process.

```js
const s = await waitForSignal("continue", { timeoutMs: 600_000 });
// s.name, s.payload?, s.at
```

Deliver with `/workflows signal <runId> <name> [json]` or `workflow_control` action `signal` (run must be `running` or `paused`; unknown run id does not create a bus).

- **DW in-process only** — not Pi `waitForEvent`, not cross-machine durable sleep; process exit drops the bus.
- Optional `timeoutMs` rejects with `AGENT_TIMEOUT`; run abort rejects with the run's abort.
- Payload must be JSON-serializable and ≤ 8KB on the control path.

