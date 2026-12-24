/** Offline Phase 4F evaluator. No model, matcher, database or production data access. */

export type EvaluationPhoto = {
  id: string
  ownerId: string
  sessionId: string
  duplicateGroupId: string
}

type Decision = { faceId: string } & (
  | { kind: 'automatic'; personId: string }
  | { kind: 'review'; candidateCount: number }
  | { kind: 'unassigned' }
)

export type HeldOutPhoto = EvaluationPhoto & {
  scenarios: readonly string[]
  labels: readonly { faceId: string; identityId: string }[]
  baseline: readonly Decision[]
  adaptive: readonly Decision[]
}

type SafetyCounts = { checks: number; violations: number }
type SafetyCase = 'manualDecision' | 'crossOwner'
type Run = 'baseline' | 'adaptive'

export type SpaceEvaluation = {
  /** A canonical identifier for one face model, revision and dimension. */
  space: string
  calibration: readonly EvaluationPhoto[]
  corrections: readonly EvaluationPhoto[]
  heldOut: readonly HeldOutPhoto[]
  safety: Record<Run, Record<SafetyCase, SafetyCounts>>
}

const qualityMetrics = ['falseMerge', 'falseSplit', 'automaticCoverage', 'reviewPer100'] as const
const safetyCases = ['manualDecision', 'crossOwner'] as const
const runs = ['baseline', 'adaptive'] as const
type QualityMetric = typeof qualityMetrics[number]
type MetricGate = { minDenominator: number; limit: number }
type ScenarioGate = { scenario: string; minPhotos: number } & (
  | { kind: 'faces'; metrics: Partial<Record<QualityMetric, MetricGate>>; minFalseSplitReduction?: number }
  | { kind: 'noFaces' }
)

export type SpaceEvaluationGate = {
  space: string
  minCalibrationPhotos: number
  minCorrectionPhotos: number
  minPhotos: number
  metrics: Record<QualityMetric, MetricGate>
  minFalseSplitReduction: number
  minSafetyChecks: Record<SafetyCase, number>
  scenarios: readonly ScenarioGate[]
}

type Ratio = { numerator: number; denominator: number; value: number | null }
type Quality = Record<QualityMetric | 'ungrouped', Ratio>
type Finding = { state: 'fail' | 'insufficient'; check: string; run?: Run }

function ratio(numerator: number, denominator: number, scale = 1): Ratio {
  return { numerator, denominator, value: denominator === 0 ? null : (numerator * scale) / denominator }
}

function requireValid(condition: unknown, message: string): asserts condition {
  // Do not include raw fixture identifiers or labels in errors.
  if (!condition) throw new Error(`Invalid People evaluation: ${message}`)
}

const validId = (value: string) => typeof value === 'string' && value.length > 0 && value === value.trim()
const count = (value: number) => Number.isSafeInteger(value) && value >= 0
const minimum = (value: number) => count(value) && value > 0
const bounded = (value: number, max: number) => Number.isFinite(value) && value >= 0 && value <= max
const status = (findings: readonly Finding[]) => findings.some(f => f.state === 'fail') ? 'fail'
  : findings.length ? 'insufficient' : 'pass'

function indexBy<T>(rows: readonly T[], idOf: (row: T) => string, message: string) {
  const index = new Map<string, T>()
  for (const row of rows) {
    const id = idOf(row)
    requireValid(validId(id) && !index.has(id), message)
    index.set(id, row)
  }
  return index
}

function validateMetrics(metrics: Partial<Record<QualityMetric, MetricGate>>, required: boolean, reduction?: number) {
  const keys = Object.keys(metrics)
  requireValid(keys.length > 0 && keys.every(key => qualityMetrics.some(metric => metric === key)), 'invalid metric gate keys')
  for (const metric of qualityMetrics) {
    const gate = metrics[metric]
    if (gate === undefined && !required) continue
    requireValid(gate && minimum(gate.minDenominator) && bounded(gate.limit, metric === 'reviewPer100' ? Infinity : 1),
      'missing or invalid metric gate')
  }
  if (required || reduction !== undefined) {
    requireValid(metrics.falseSplit && reduction !== undefined && bounded(reduction, 1), 'invalid false split reduction gate')
  }
}

function validateDecisions(photo: HeldOutPhoto) {
  const labels = indexBy(photo.labels, label => label.faceId, 'duplicate or invalid labeled face')
  requireValid(photo.labels.every(label => validId(label.identityId)), 'invalid identity label')
  function forRun(run: Run) {
    const decisions = indexBy(photo[run], decision => decision.faceId, 'duplicate or invalid decision face')
    requireValid(decisions.size === labels.size, 'decisions must cover exactly the labeled faces')
    for (const decision of decisions.values()) {
      requireValid(labels.has(decision.faceId), 'decision for an unlabeled face')
      requireValid(decision.kind === 'unassigned' || (decision.kind === 'automatic' && validId(decision.personId))
        || (decision.kind === 'review' && minimum(decision.candidateCount)), 'invalid decision')
    }
    return decisions
  }
  // Pair each independent run with labels by ID, never by array position.
  return { baseline: forRun('baseline'), adaptive: forRun('adaptive') }
}

type PreparedPhoto = { photo: HeldOutPhoto; decisions: ReturnType<typeof validateDecisions> }

function evaluateRun(rows: readonly PreparedPhoto[], run: Run): Quality {
  const identities = new Map<string, number>()
  const groups = new Map<string, number>()
  const groupedIdentities = new Map<string, number>()
  let observations = 0, automatic = 0, reviews = 0, same = 0, merged = 0, sameMerged = 0
  function pairsAdded(map: Map<string, number>, keyParts: string[]) {
    const key = JSON.stringify(keyParts)
    const previous = map.get(key) ?? 0
    map.set(key, previous + 1)
    return previous
  }
  for (const { photo, decisions } of rows) {
    for (const { faceId, identityId } of photo.labels) {
      const decision = decisions[run].get(faceId)!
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
  requireValid([observations, reviews, same, merged].every(count), 'metric counts exceed safe integer range')
  return {
    falseMerge: ratio(merged - sameMerged, merged),
    falseSplit: ratio(same - sameMerged, same),
    automaticCoverage: ratio(automatic, observations),
    reviewPer100: ratio(reviews, observations, 100),
    ungrouped: ratio(observations - automatic, observations)
  }
}

function evaluateSlice(rows: readonly PreparedPhoto[], minPhotos: number,
  metrics?: Partial<Record<QualityMetric, MetricGate>>, minFalseSplitReduction?: number) {
  const baseline = evaluateRun(rows, 'baseline')
  const adaptive = evaluateRun(rows, 'adaptive')
  const findings: Finding[] = []
  if (rows.length < minPhotos) findings.push({ state: 'insufficient', check: 'photos' })
  const adaptiveMinusBaseline = Object.fromEntries([...qualityMetrics, 'ungrouped' as const].map(metric => {
    const before = baseline[metric], after = adaptive[metric]
    const change = before.denominator === after.denominator
      ? ratio(after.numerator - before.numerator, before.denominator, metric === 'reviewPer100' ? 100 : 1).value
      : before.value === null || after.value === null ? null : after.value - before.value
    return [metric, change]
  })) as Record<keyof Quality, number | null>
  for (const metric of qualityMetrics) {
    const gate = metrics?.[metric]
    if (!gate) continue
    for (const run of runs) {
      const result = run === 'baseline' ? baseline[metric] : adaptive[metric]
      if (result.denominator < gate.minDenominator) findings.push({ state: 'insufficient', check: metric, run })
    }
    const value = adaptive[metric].value
    if (adaptive[metric].denominator >= gate.minDenominator && value !== null
      && (metric === 'automaticCoverage' ? value < gate.limit : value > gate.limit)) {
      findings.push({ state: 'fail', check: metric, run: 'adaptive' })
    }
  }
  if (minFalseSplitReduction !== undefined) {
    const change = adaptiveMinusBaseline.falseSplit
    const minPairs = metrics?.falseSplit?.minDenominator ?? Infinity
    if (change === null || baseline.falseSplit.denominator < minPairs || adaptive.falseSplit.denominator < minPairs) {
      findings.push({ state: 'insufficient', check: 'falseSplitReduction' })
    }
    else if (-change < minFalseSplitReduction) findings.push({ state: 'fail', check: 'falseSplitReduction' })
  }
  return { photos: rows.length, baseline, adaptive, adaptiveMinusBaseline, findings, status: status(findings) }
}

/** Invalid or overlapping fixture manifests throw. Valid fixtures return pass/fail/insufficient evidence. */
export function evaluatePeopleQuality(spaces: readonly SpaceEvaluation[], gates: readonly SpaceEvaluationGate[]) {
  const spacesById = indexBy(spaces, input => input.space, 'duplicate or invalid input space')
  const gatesById = indexBy(gates, gate => gate.space, 'duplicate or invalid gate space')
  requireValid(gatesById.size > 0 && spaces.every(input => gatesById.has(input.space)), 'missing space gates')

  // Check partitions globally, including across spaces. A photo can be evaluated in
  // different spaces but only with consistent provenance and in the same partition.
  const photoProvenance = new Map<string, string>()
  const sessionSplits = new Map<string, string>()
  const duplicateSplits = new Map<string, string>()
  for (const input of spacesById.values()) {
    for (const split of ['calibration', 'corrections', 'heldOut'] as const) {
      const photos = indexBy(input[split], (photo: EvaluationPhoto) => photo.id, 'duplicate or invalid photo ID in partition')
      const heldOutGroups = new Set<string>()
      for (const photo of photos.values()) {
        requireValid([photo.ownerId, photo.sessionId, photo.duplicateGroupId].every(validId), 'missing photo provenance')
        const provenance = JSON.stringify([split, photo.ownerId, photo.sessionId, photo.duplicateGroupId])
        requireValid(!photoProvenance.has(photo.id) || photoProvenance.get(photo.id) === provenance,
          'photo leakage or conflicting provenance')
        requireValid(!sessionSplits.has(photo.sessionId) || sessionSplits.get(photo.sessionId) === split, 'session leakage')
        requireValid(!duplicateSplits.has(photo.duplicateGroupId) || duplicateSplits.get(photo.duplicateGroupId) === split,
          'near-duplicate photo leakage')
        requireValid(split !== 'heldOut' || !heldOutGroups.has(photo.duplicateGroupId), 'duplicate group repeated in held-out space')
        heldOutGroups.add(photo.duplicateGroupId)
        photoProvenance.set(photo.id, provenance)
        sessionSplits.set(photo.sessionId, split)
        duplicateSplits.set(photo.duplicateGroupId, split)
      }
    }
  }

  const reports = [...gatesById.values()].map(gate => {
    requireValid([gate.minPhotos, gate.minCalibrationPhotos, gate.minCorrectionPhotos].every(minimum), 'invalid photo minimum')
    requireValid(safetyCases.every(test => minimum(gate.minSafetyChecks[test])), 'invalid safety minimum')
    validateMetrics(gate.metrics, true, gate.minFalseSplitReduction)
    const scenarioGates = indexBy(gate.scenarios, item => item.scenario, 'duplicate or invalid scenario gate')
    requireValid(scenarioGates.size > 0, 'missing scenario gates')
    const input = spacesById.get(gate.space)
    const scenarioRows = new Map<string, PreparedPhoto[]>()
    const rows = (input?.heldOut ?? []).map(photo => {
      const row = { photo, decisions: validateDecisions(photo) }
      const scenarios = new Set(photo.scenarios)
      requireValid(scenarios.size > 0 && scenarios.size === photo.scenarios.length, 'missing or duplicate photo scenario')
      for (const scenario of scenarios) {
        const scenarioGate = scenarioGates.get(scenario)
        requireValid(scenarioGate, 'photo uses an unconfigured scenario')
        requireValid((scenarioGate.kind === 'noFaces') === (photo.labels.length === 0), 'labels do not match scenario kind')
        const bucket = scenarioRows.get(scenario) ?? []
        bucket.push(row)
        scenarioRows.set(scenario, bucket)
      }
      return row
    })
    const scenarios = gate.scenarios.map(scenario => {
      requireValid(minimum(scenario.minPhotos), 'invalid scenario photo minimum')
      const subset = scenarioRows.get(scenario.scenario) ?? []
      if (scenario.kind === 'faces') {
        validateMetrics(scenario.metrics, false, scenario.minFalseSplitReduction)
        return { scenario: scenario.scenario, ...evaluateSlice(subset, scenario.minPhotos, scenario.metrics, scenario.minFalseSplitReduction) }
      }
      requireValid(scenario.kind === 'noFaces', 'invalid scenario kind')
      return { scenario: scenario.scenario, ...evaluateSlice(subset, scenario.minPhotos) }
    })

    const overall = evaluateSlice(rows, gate.minPhotos, gate.metrics, gate.minFalseSplitReduction)
    const findings = overall.findings
    const partitionPhotos = { calibration: input?.calibration.length ?? 0, corrections: input?.corrections.length ?? 0 }
    if (partitionPhotos.calibration < gate.minCalibrationPhotos) findings.push({ state: 'insufficient', check: 'calibrationPhotos' })
    if (partitionPhotos.corrections < gate.minCorrectionPhotos) findings.push({ state: 'insufficient', check: 'correctionPhotos' })
    function safetyRatio(run: Run, test: SafetyCase): Ratio {
      const result = input ? input.safety[run][test] : { checks: 0, violations: 0 }
      requireValid(result && count(result.checks) && count(result.violations) && result.violations <= result.checks,
        'invalid safety evidence')
      if (result.checks < gate.minSafetyChecks[test]) findings.push({ state: 'insufficient', check: test, run })
      if (result.violations > 0) findings.push({ state: 'fail', check: test, run })
      return ratio(result.violations, result.checks)
    }
    const safety = {
      baseline: { manualDecision: safetyRatio('baseline', 'manualDecision'), crossOwner: safetyRatio('baseline', 'crossOwner') },
      adaptive: { manualDecision: safetyRatio('adaptive', 'manualDecision'), crossOwner: safetyRatio('adaptive', 'crossOwner') }
    }
    const sliceFindings = scenarios.flatMap(scenario => scenario.findings)
    return { ...overall, space: gate.space, partitionPhotos, safety, scenarios, status: status([...findings, ...sliceFindings]) }
  })
  return { status: status(reports.flatMap(report => [...report.findings, ...report.scenarios.flatMap(s => s.findings)])), spaces: reports }
}
