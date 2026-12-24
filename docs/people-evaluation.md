# People quality evaluation (Phase 4F)

`evaluatePeopleQuality(spaces, gates)` in [`backend/src/modules/ai/people/evaluation.ts`](../backend/src/modules/ai/people/evaluation.ts) scores already-produced decisions; it does not detect faces, match people, tune thresholds, or read any service or file. There is no default gate, approved dataset, or claimed quality target. Its synthetic tests check the arithmetic and failure modes, not model quality or Phase 4 completion.

## Prepare a run

1. Before tuning, agree on the consented dataset, model/revision/dimensions, split manifest, minimum samples, baseline, quality limits, adaptation target, and safety checks. Use isolated resources. Do not use production collections without explicit permission.
2. Build calibration, correction, and held-out partitions. Assign stable opaque photo IDs, capture `sessionId`s, and `duplicateGroupId`s before splitting. Group exact copies, variants and near-duplicates together; give a unique group to a photo without duplicates. IDs for photos, sessions and duplicate groups must be consistent across owners and embedding spaces wherever the source is shared. Include at most one held-out photo per duplicate group per space. For adaptation, use new sessions of people represented in the correction examples, not the corrected photo or any variant. The evaluator rejects declared photo, session and duplicate-group overlap between partitions, even across spaces. It cannot detect undeclared duplicates or tell whether a supplied partition was actually used during tuning.
3. Label each valid held-out face with a photo-local face ID and an opaque owner-local identity ID. Use the same identity label for the same individual across photos within that owner's space. Include photos with multiple faces and photos with none. Predeclare scenario tags for different capture conditions, lookalikes, group photos, age/pose/light/expression variation, partial occlusion, no faces, and new people with no profile. A photo can have multiple tags. Do not drop hard examples after seeing results.
4. Freeze and run the same model, initial collection, thresholds, input order and held-out photos in both arms. The baseline does not use feedback to match new faces; the adaptive arm uses only the designated correction examples. Export one decision per labeled face in each arm: automatic (with the stable owner-local output Person/group ID), review (with the positive number of candidates presented), or unassigned. Do not turn review or manual actions into automatic placements. Treat missing, duplicate or unexpected face decisions as an invalid fixture, not an abstention. No-face photos must have empty labels and outputs. Keep audit records of consent, label adjudication, configuration and partition provenance outside the evaluator.
5. Supply observed manual-decision and cross-owner safety check totals and violations in `safety` for each space and run. Use separately verified cases, e.g. an automatic attempt to undo a valid manual decision or access another owner's reference, result, cover, or mutation. These counts must come from checks actually exercised, not from absence of failures in the held-out predictions. Neither the owner-scoped pair calculations nor this evaluator substitute for the authorization and lifecycle E2E tests.

## Read the report

Every metric returns `{ numerator, denominator, value }`. `value` is `null` when the denominator is zero. Track each embedding space independently, with its own predeclared gate. Each scenario repeats the quality calculations on its tagged photos; a pair counts in a scenario only when **both** faces belong to that slice. Scenarios with overlapping tags are not additive.

| Metric | Numerator | Denominator |
| --- | --- | --- |
| False merge | Automatically co-grouped pairs with different labels | All automatically co-grouped pairs |
| False split | Same-label pairs not automatically co-grouped | All same-label pairs |
| Automatic coverage | Automatically placed observations | All valid observations |
| Review per 100 | Review candidates presented | All valid observations; ratio × 100 |
| Ungrouped | Observations in review or unassigned | All valid observations |
| Safety (by check type and run) | Observed violations | Checks actually exercised |

Pairs are unordered, distinct observations within one owner and space. Each ungrouped observation acts as a singleton for false split; two reviews are never grouped. Photo and observation counts are different: a group photo can contribute multiple observations, and a no-face photo contributes none. `adaptiveMinusBaseline` reports raw changes in the same units as the metrics; negative false split is improvement. Delta is null if either rate is unavailable. These are observed point estimates, not confidence intervals or verified guarantees.

Space gates require positive minimum photo counts for all three partitions, positive denominator minimums for both runs for the four quality metrics, an adaptive maximum for false merge, false split and reviews per 100, and an adaptive minimum for coverage. The adaptive reduction in false split (baseline minus adaptive, on a 0–1 scale) has its own configurable minimum. Face scenarios gate explicitly selected metrics (at least one) with the same rules and can also gate split reduction; ungated metrics still appear in the report. A no-face scenario gates on photo count and exact empty exports rather than on nonexistent face denominators. Safety rates are space-level; both runs need the configured positive check minimum per safety category and zero violations.

Missing configured spaces/scenarios, too few samples, or small/zero required denominators cannot pass. `insufficient` means more evidence is needed; `fail` takes precedence when a sufficiently supported limit is violated or any safety violation is observed. Invalid inputs (including leakage or unexpected scenarios) throw and must be treated as blocked, not as a pass. The overall result passes only if every configured space and scenario passes; a strong aggregate does not excuse a failing slice.

## Reproduce the synthetic checks

```sh
cd backend
node --import tsx --test tests/ai/people-evaluation.test.ts
./node_modules/.bin/tsc -p tsconfig.ai.json --noEmit
```

For real evaluation, record the reproduction commands, source/model versions, frozen configuration, sanitized reports and separate E2E evidence. The remaining requirements in [Phase 4F](phase-4-face-grouping-and-people-management.md#4f-quality-evaluation--e2e-validation) still apply, including real-worker evaluation and correction/undo, recovery and isolation tests. Do not publish images, names, embeddings, tokens or private feedback in reports.
