import { qualityMetrics } from './evaluation-types.js'
import type { Decision, EvaluationPhoto, HeldOutPhoto, MetricGate, PreparedPhoto, QualityMetric, Run, ScenarioGate, SliceGate, SpaceEvaluation, SpaceEvaluationGate } from './evaluation-types.js'

export function requireValid(condition: unknown, message: string): asserts condition {
  // WHY: Error messages must not include raw fixture identifiers or labels.
  if (!Boolean(condition)) throw new Error(`Invalid People evaluation: ${message}`)
}

const validId = (value: string) => typeof value === 'string' && value.length > 0 && value === value.trim()
export const count = (value: number) => Number.isSafeInteger(value) && value >= 0
export const minimum = (value: number) => count(value) && value > 0
const bounded = (value: number, max: number) => Number.isFinite(value) && value >= 0 && value <= max

export function indexBy<Row>(rows: readonly Row[], { idOf, message }: { idOf: (row: Row) => string; message: string }) {
  const index = new Map<string, Row>()
  for (const row of rows) {
    const id = idOf(row)
    requireValid(validId(id) && !index.has(id), message)
    index.set(id, row)
  }
  return index
}

function validMetricGate(gate: MetricGate | null | undefined, metric: QualityMetric): boolean {
  return gate != null && minimum(gate.minDenominator) && bounded(gate.limit, metric === 'reviewPer100' ? Infinity : 1)
}

export function validateMetrics({ metrics, minFalseSplitReduction }: Required<Pick<SliceGate, 'metrics'>> & SliceGate, required: boolean) {
  const keys = Object.keys(metrics)
  requireValid(keys.length > 0 && keys.every(key => qualityMetrics.some(metric => metric === key)), 'invalid metric gate keys')
  for (const metric of qualityMetrics) {
    const gate = Reflect.get(metrics, metric)
    if (gate === undefined && !required) continue
    requireValid(validMetricGate(gate, metric), 'missing or invalid metric gate')
  }
  if (required || minFalseSplitReduction !== undefined) {
    requireValid(Boolean(metrics.falseSplit) && minFalseSplitReduction !== undefined && bounded(minFalseSplitReduction, 1),
      'invalid false split reduction gate')
  }
}

function validateRun(decisions: readonly Decision[], labels: ReadonlyMap<string, unknown>) {
  const byId = indexBy(decisions, { idOf: decision => decision.faceId, message: 'duplicate or invalid decision face' })
  requireValid(byId.size === labels.size, 'decisions must cover exactly the labeled faces')
  for (const decision of byId.values()) {
    requireValid(labels.has(decision.faceId), 'decision for an unlabeled face')
    requireValid(decision.kind === 'unassigned' || (decision.kind === 'automatic' && validId(decision.personId))
      || (decision.kind === 'review' && minimum(decision.candidateCount)), 'invalid decision')
  }
  return byId
}

function validateDecisions(photo: HeldOutPhoto): Record<Run, ReadonlyMap<string, Decision>> {
  const labels = indexBy(photo.labels, { idOf: label => label.faceId, message: 'duplicate or invalid labeled face' })
  requireValid(photo.labels.every(label => validId(label.identityId)), 'invalid identity label')
  // WHY: Pair each independent run with labels by ID, never by array position.
  return { baseline: validateRun(photo.baseline, labels), adaptive: validateRun(photo.adaptive, labels) }
}

type Partition = 'calibration' | 'corrections' | 'heldOut'

function validatePhotoProvenance(photo: EvaluationPhoto, { split, photoProvenance, sessionSplits, duplicateSplits, heldOutGroups }: {
  split: Partition; photoProvenance: Map<string, string>; sessionSplits: Map<string, Partition>;
  duplicateSplits: Map<string, Partition>; heldOutGroups: Set<string>
}) {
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

export function validatePartitions(spaces: Iterable<SpaceEvaluation>) {
  // WHY: Photos can appear in multiple model spaces only with consistent provenance in the same partition.
  const photoProvenance = new Map<string, string>()
  const sessionSplits = new Map<string, Partition>()
  const duplicateSplits = new Map<string, Partition>()
  for (const input of spaces) {
    const partitions: ReadonlyArray<readonly [Partition, readonly EvaluationPhoto[]]> = [
      ['calibration', input.calibration], ['corrections', input.corrections], ['heldOut', input.heldOut],
    ]
    for (const [split, rows] of partitions) {
      const photos = indexBy(rows, { idOf: photo => photo.id, message: 'duplicate or invalid photo ID in partition' })
      const heldOutGroups = new Set<string>()
      for (const photo of photos.values()) {
        validatePhotoProvenance(photo, { split, photoProvenance, sessionSplits, duplicateSplits, heldOutGroups })
      }
    }
  }
}

export function validateSpaceGate(gate: SpaceEvaluationGate) {
  requireValid([gate.minPhotos, gate.minCalibrationPhotos, gate.minCorrectionPhotos].every(minimum), 'invalid photo minimum')
  requireValid(minimum(gate.minSafetyChecks.manualDecision) && minimum(gate.minSafetyChecks.crossOwner), 'invalid safety minimum')
  validateMetrics(gate, true)
  const scenarioGates = indexBy(gate.scenarios, { idOf: item => item.scenario, message: 'duplicate or invalid scenario gate' })
  requireValid(scenarioGates.size > 0, 'missing scenario gates')
  return scenarioGates
}

export function preparePhotos(heldOut: readonly HeldOutPhoto[], scenarioGates: ReadonlyMap<string, ScenarioGate>) {
  const scenarioRows = new Map<string, PreparedPhoto[]>()
  const rows = heldOut.map(photo => {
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
  return { rows, scenarioRows }
}
