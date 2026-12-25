# People quality evaluation

[The evaluator](../backend/src/modules/ai/people/evaluation.ts) scores decisions, not raw photos. Synthetic tests validate arithmetic, not model quality. There are no approved default gates.

## Prepare a run

1. Obtain consent. Before tuning, freeze the model, revision, dimensions, dataset, scenario tags, sample minimums, quality thresholds and safety checks.
2. Separate calibration, correction and held-out sets by photo, capture session and duplicate group, including across owners and spaces. Use consistent opaque IDs. Keep variants together and only one held-out photo per duplicate group per space. Adaptation must use new sessions, not corrected photos.
3. Use photo-local face IDs and stable owner-local identity labels. Include lookalikes, groups, new people, difficult conditions and no-face photos. Do not discard hard cases after scoring.
4. Compare identical starting collections, model, thresholds, input order and held-out photos. Only the adaptive run receives correction examples. Export exactly one decision per face: automatic group ID, review candidate count or unassigned. No-face photos need empty labels and outputs.
5. Independently test manual-decision preservation and cross-owner isolation. Report actual checks and violations per space and run, never inferred counts.

## Interpret results

| Metric | Numerator | Denominator |
| --- | --- | --- |
| False merge | Automatically co-grouped pairs with different labels | All automatically co-grouped pairs |
| False split | Same-label pairs not automatically co-grouped | All same-label pairs |
| Automatic coverage | Automatically placed observations | All valid observations |
| Review per 100 | Review candidates presented | All valid observations; ratio × 100 |
| Ungrouped | Observations in review or unassigned | All valid observations |
| Safety (by check type and run) | Observed violations | Checks actually exercised |

Count unordered pairs within one owner and space. Both faces must belong to a scenario for the pair to count. Tags can overlap. Ungrouped faces count as singletons. Zero denominators yield null. A negative `adaptiveMinusBaseline` for false splits means improvement.

Every configured space and scenario must pass. Require sufficient photos, observations and safety checks in both runs. Gate adaptive error rates, review burden, coverage and split reduction. For no-face scenarios gate photo count and empty output. Safety requires zero violations. `insufficient`, invalid inputs and leakage all block approval.

## Reproduce the synthetic checks

```sh
cd backend
node --import tsx --test tests/ai/people-evaluation.test.ts
./node_modules/.bin/tsc -p tsconfig.ai.json --noEmit
```

Keep sanitized reports, model versions and frozen gates. Never publish faces, vectors or identifiers.
