import { count, indexBy, minimum, preparePhotos, requireValid, validateMetrics, validatePartitions, validateSpaceGate } from './evaluation-manifest.js'
import { evaluateSlice, ratio, status } from './evaluation-metrics.js'
import type { Finding, PreparedPhoto, Run, SafetyCounts, ScenarioGate, SpaceEvaluation, SpaceEvaluationGate } from './evaluation-types.js'

export type { EvaluationPhoto, HeldOutPhoto, SpaceEvaluation, SpaceEvaluationGate } from './evaluation-types.js'

function hasValidSafetyEvidence(result: SafetyCounts | null | undefined): result is SafetyCounts {
  return result != null && count(result.checks) && count(result.violations) && result.violations <= result.checks
}

function evaluateSafety(findings: Finding[], { input, gate }: { input: SpaceEvaluation | undefined; gate: SpaceEvaluationGate }) {
  function evaluateRun(run: Run) {
    const evidence = input === undefined ? undefined : run === 'baseline' ? input.safety.baseline : input.safety.adaptive
    function safetyRatio(test: keyof SpaceEvaluationGate['minSafetyChecks']) {
      const result = input === undefined ? { checks: 0, violations: 0 }
        : test === 'manualDecision' ? evidence?.manualDecision : evidence?.crossOwner
      requireValid(hasValidSafetyEvidence(result), 'invalid safety evidence')
      const minChecks = test === 'manualDecision' ? gate.minSafetyChecks.manualDecision : gate.minSafetyChecks.crossOwner
      if (result.checks < minChecks) findings.push({ state: 'insufficient', check: test, run })
      if (result.violations > 0) findings.push({ state: 'fail', check: test, run })
      return ratio({ numerator: result.violations, denominator: result.checks })
    }
    return { manualDecision: safetyRatio('manualDecision'), crossOwner: safetyRatio('crossOwner') }
  }
  return { baseline: evaluateRun('baseline'), adaptive: evaluateRun('adaptive') }
}

function validateNoFacesScenario(kind: string) {
  requireValid(kind === 'noFaces', 'invalid scenario kind')
}

function evaluateScenario(scenario: ScenarioGate, scenarioRows: ReadonlyMap<string, PreparedPhoto[]>) {
  requireValid(minimum(scenario.minPhotos), 'invalid scenario photo minimum')
  const subset = scenarioRows.get(scenario.scenario) ?? []
  if (scenario.kind === 'faces') {
    validateMetrics(scenario, false)
    return { scenario: scenario.scenario, ...evaluateSlice(subset, scenario) }
  }
  validateNoFacesScenario(scenario.kind)
  return { scenario: scenario.scenario, ...evaluateSlice(subset, { minPhotos: scenario.minPhotos }) }
}

function evaluateSpace(gate: SpaceEvaluationGate, input: SpaceEvaluation | undefined) {
  const scenarioGates = validateSpaceGate(gate)
  const { rows, scenarioRows } = preparePhotos(input?.heldOut ?? [], scenarioGates)
  const scenarios = gate.scenarios.map(scenario => evaluateScenario(scenario, scenarioRows))
  const overall = evaluateSlice(rows, gate)
  const findings = overall.findings
  const partitionPhotos = { calibration: input?.calibration.length ?? 0, corrections: input?.corrections.length ?? 0 }
  if (partitionPhotos.calibration < gate.minCalibrationPhotos) findings.push({ state: 'insufficient', check: 'calibrationPhotos' })
  if (partitionPhotos.corrections < gate.minCorrectionPhotos) findings.push({ state: 'insufficient', check: 'correctionPhotos' })
  const safety = evaluateSafety(findings, { input, gate })
  const sliceFindings = scenarios.flatMap(scenario => scenario.findings)
  return { ...overall, space: gate.space, partitionPhotos, safety, scenarios, status: status([...findings, ...sliceFindings]) }
}

// DESIGN: Offline evaluator for canonical model spaces; no model, matcher, database or production data access.
export function evaluatePeopleQuality(spaces: readonly SpaceEvaluation[], gates: readonly SpaceEvaluationGate[]) {
  const spacesById = indexBy(spaces, { idOf: input => input.space, message: 'duplicate or invalid input space' })
  const gatesById = indexBy(gates, { idOf: gate => gate.space, message: 'duplicate or invalid gate space' })
  requireValid(gatesById.size > 0 && spaces.every(input => gatesById.has(input.space)), 'missing space gates')
  validatePartitions(spacesById.values())
  const reports = [...gatesById.values()].map(gate => evaluateSpace(gate, spacesById.get(gate.space)))
  return {
    status: status(reports.flatMap(report => [...report.findings, ...report.scenarios.flatMap(scenario => scenario.findings)])),
    spaces: reports,
  }
}
