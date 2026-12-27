# Specialized helpers

## completenessCheck

Check whether task results are complete and return missing items:

```js
const verdict = await completenessCheck(taskArgs, results);
// returns { complete: boolean, missing?: string[] } | null (no verdict if the critic failed locally; run-level failures propagate)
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
- The helper catches token-budget and agent-cap errors and returns accumulated items locally. That does not clear a run-level failure or satisfy a failed named phase.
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
