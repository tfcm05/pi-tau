# Retry helper

## retry

Bounded retry of one thunk call:

```js
const result = await retry(
  async (attempt) => { /* one attempt */ },
  {
    attempts: 3,  // total attempts (default 3; overriding the default requires a finite integer)
    until: (result) => result !== null,  // optional acceptance predicate
  },
);
```

- `attempt` starts at 0; `attempts` is the total number of thunk invocations
- `until` must be **synchronous**; returning a Promise is treated as truthy and the first result is accepted
- When `until` is omitted, the first result is accepted (regardless of `attempts`)
- Stops when `until(result)` is true; on exhaustion returns only the last result without attempt metadata

## Difference from runtime retries

- **Runtime retries**: controlled by `agentRetries` and current admission. Timeout, connection failure or empty output alone do not prove that work never started. Exhaustion throws; don't add semantic retries to compensate for it.
- **`retry()`**: in-script semantic retry, re-attempting business logic whose result does not satisfy a condition
- Bound both layers separately; do not confuse them