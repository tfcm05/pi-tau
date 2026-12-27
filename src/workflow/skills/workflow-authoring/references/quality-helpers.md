# Quality helpers

A missing vote can yield a partial verdict in an ungrouped script. In a named phase, a failed review still prevents the phase from completing.

## Capacity

- `maxAgents` counts logical `agent()` calls in the shared run tree: `verify` = `reviewers` (default 2), `judgePanel` = valid `attempts` entries × `judges` (default 3), `completenessCheck` = 1
- `reviewers`/`judges` use defaults only when omitted/`undefined`; a provided value (including `null`) must be a finite integer ≥ 1, otherwise a `TypeError` is thrown — the helper prechecks the whole fan-out before starting
- Sparse holes in `attempts` are absent candidates and occupy no slots; valid candidates keep their original input index
- Agent execution retries do not occupy extra slots; each planned `agent()` call inside `retry()`/`gate()`/`loopUntilDry()` callbacks needs its own slot. Prechecks cover only known expansions, never arbitrary callbacks or data-dependent workloads
- External pause/stop abort takes priority over capacity prechecks and fan-out validation; no helper agent starts after an abort

## verify

Truth-check a single result and return vote statistics:

```js
const verdict = await verify(item, {
  reviewers: 2,       // reviewers (default 2; default applies only when omitted/undefined; a provided value must be a finite integer ≥ 1, otherwise a TypeError is thrown)
  threshold: 0.5,     // pass threshold (default 0.5, inclusive comparison)
  lens: "plausibility", // optional lens; multiple lenses rotate across reviewers
});
// returns { real: boolean, realCount: number, total: number,
//     votes: [{ real: boolean, reason?: string }] }
```

- Failed reviews are ignored; successful votes form the denominator of `realCount / total`
- With no successful review, `real` is `false`

## judgePanel

Score multiple candidates and pick the best:

```js
const best = await judgePanel(candidates, {
  judges: 3,                  // judges (default 3; default applies only when omitted/undefined; a provided value must be a finite integer ≥ 1, otherwise a TypeError is thrown)
  rubric: "overall quality and correctness", // scoring rubric
});
// returns { index, attempt, score, judgments: [{ score, reason? }] }
```

- Failed judgments are ignored; a candidate's score averages only successful judgments, and a candidate with no successful judgment scores 0
- Highest average score wins, ties broken by the stable input index; an empty candidate list throws a `TypeError`