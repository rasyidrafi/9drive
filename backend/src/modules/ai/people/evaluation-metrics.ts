import { count, requireValid } from './evaluation-manifest.js'
import { qualityMetrics } from './evaluation-types.js'
import type {
  Finding,
  MetricGate,
  PreparedPhoto,
  Quality,
  QualityMetric,
  Ratio,
  Run,
  SliceGate,
} from './evaluation-types.js'

const PER_HUNDRED = 100

export function ratio(
  { numerator, denominator }: { numerator: number; denominator: number },
  scale = 1,
): Ratio {
  return {
    numerator,
    denominator,
    value: denominator === 0 ? null : (numerator * scale) / denominator,
  }
}

export const status = (findings: readonly Finding[]) =>
  findings.some((finding) => finding.state === 'fail')
    ? 'fail'
    : findings.length > 0
      ? 'insufficient'
      : 'pass'

function pairsAdded(map: Map<string, number>, keyParts: string[]) {
  const key = JSON.stringify(keyParts)
  const previous = map.get(key) ?? 0
  map.set(key, previous + 1)
  return previous
}

function evaluateRun(rows: readonly PreparedPhoto[], run: Run): Quality {
  const identities = new Map<string, number>()
  const groups = new Map<string, number>()
  const groupedIdentities = new Map<string, number>()
  let observations = 0,
    automatic = 0,
    reviews = 0,
    same = 0,
    merged = 0,
    sameMerged = 0
  for (const { photo, decisions } of rows) {
    const byId = run === 'baseline' ? decisions.baseline : decisions.adaptive
    for (const { faceId, identityId } of photo.labels) {
      const decision = byId.get(faceId)
      requireValid(decision !== undefined, 'missing face decision')
      observations++
      same += pairsAdded(identities, [photo.ownerId, identityId])
      if (decision.kind === 'automatic') {
        automatic++
        merged += pairsAdded(groups, [photo.ownerId, decision.personId])
        sameMerged += pairsAdded(groupedIdentities, [photo.ownerId, decision.personId, identityId])
      } else if (decision.kind === 'review') {
        reviews += decision.candidateCount
      }
    }
  }
  requireValid(
    [observations, reviews, same, merged].every(count),
    'metric counts exceed safe integer range',
  )
  return {
    falseMerge: ratio({ numerator: merged - sameMerged, denominator: merged }),
    falseSplit: ratio({ numerator: same - sameMerged, denominator: same }),
    automaticCoverage: ratio({ numerator: automatic, denominator: observations }),
    reviewPer100: ratio({ numerator: reviews, denominator: observations }, PER_HUNDRED),
    ungrouped: ratio({ numerator: observations - automatic, denominator: observations }),
  }
}

function metricChange({ before, after }: { before: Ratio; after: Ratio }, scale = 1) {
  if (before.denominator === after.denominator) {
    return ratio(
      { numerator: after.numerator - before.numerator, denominator: before.denominator },
      scale,
    ).value
  }
  return before.value === null || after.value === null ? null : after.value - before.value
}

function qualityChange(baseline: Quality, adaptive: Quality): Record<keyof Quality, number | null> {
  return {
    falseMerge: metricChange({ before: baseline.falseMerge, after: adaptive.falseMerge }),
    falseSplit: metricChange({ before: baseline.falseSplit, after: adaptive.falseSplit }),
    automaticCoverage: metricChange({
      before: baseline.automaticCoverage,
      after: adaptive.automaticCoverage,
    }),
    reviewPer100: metricChange(
      { before: baseline.reviewPer100, after: adaptive.reviewPer100 },
      PER_HUNDRED,
    ),
    ungrouped: metricChange({ before: baseline.ungrouped, after: adaptive.ungrouped }),
  }
}

function checkMetric(
  findings: Finding[],
  {
    metric,
    gate,
    baseline,
    adaptive,
  }: {
    metric: QualityMetric
    gate: MetricGate
    baseline: Ratio
    adaptive: Ratio
  },
) {
  if (baseline.denominator < gate.minDenominator)
    findings.push({ state: 'insufficient', check: metric, run: 'baseline' })
  if (adaptive.denominator < gate.minDenominator)
    findings.push({ state: 'insufficient', check: metric, run: 'adaptive' })
  const value = adaptive.value
  if (
    adaptive.denominator >= gate.minDenominator &&
    value !== null &&
    (metric === 'automaticCoverage' ? value < gate.limit : value > gate.limit)
  ) {
    findings.push({ state: 'fail', check: metric, run: 'adaptive' })
  }
}

function checkReduction(
  findings: Finding[],
  {
    baseline,
    adaptive,
    change,
    gate,
  }: {
    baseline: Ratio
    adaptive: Ratio
    change: number | null
    gate: SliceGate
  },
) {
  if (gate.minFalseSplitReduction === undefined) return
  const minPairs = gate.metrics?.falseSplit?.minDenominator ?? Infinity
  if (change === null || baseline.denominator < minPairs || adaptive.denominator < minPairs) {
    findings.push({ state: 'insufficient', check: 'falseSplitReduction' })
  } else if (-change < gate.minFalseSplitReduction)
    findings.push({ state: 'fail', check: 'falseSplitReduction' })
}

export function evaluateSlice(rows: readonly PreparedPhoto[], gate: SliceGate) {
  const baseline = evaluateRun(rows, 'baseline')
  const adaptive = evaluateRun(rows, 'adaptive')
  const findings: Finding[] = []
  if (rows.length < gate.minPhotos) findings.push({ state: 'insufficient', check: 'photos' })
  const adaptiveMinusBaseline = qualityChange(baseline, adaptive)
  if (gate.metrics != null) {
    for (const metric of qualityMetrics) {
      const metricGate = Reflect.get(gate.metrics, metric)
      if (metricGate)
        checkMetric(findings, {
          metric,
          gate: metricGate,
          baseline: Reflect.get(baseline, metric),
          adaptive: Reflect.get(adaptive, metric),
        })
    }
  }
  checkReduction(findings, {
    baseline: baseline.falseSplit,
    adaptive: adaptive.falseSplit,
    change: adaptiveMinusBaseline.falseSplit,
    gate,
  })
  return {
    photos: rows.length,
    baseline,
    adaptive,
    adaptiveMinusBaseline,
    findings,
    status: status(findings),
  }
}
