export type EvaluationPhoto = {
  id: string
  ownerId: string
  sessionId: string
  duplicateGroupId: string
}

export type Decision = { faceId: string } & (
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

export const safetyCases = ['manualDecision', 'crossOwner'] as const
export type SafetyCounts = { checks: number; violations: number }
type SafetyCase = (typeof safetyCases)[number]
export type Run = 'baseline' | 'adaptive'

export type SpaceEvaluation = {
  // DESIGN: A canonical identifier for one face model, revision and dimension.
  space: string
  calibration: readonly EvaluationPhoto[]
  corrections: readonly EvaluationPhoto[]
  heldOut: readonly HeldOutPhoto[]
  safety: Record<Run, Record<SafetyCase, SafetyCounts>>
}

export const qualityMetrics = [
  'falseMerge',
  'falseSplit',
  'automaticCoverage',
  'reviewPer100',
] as const
export type QualityMetric = (typeof qualityMetrics)[number]
export type MetricGate = { minDenominator: number; limit: number }
export type SliceGate = {
  minPhotos: number
  metrics?: Partial<Record<QualityMetric, MetricGate>>
  minFalseSplitReduction?: number
}
export type ScenarioGate = { scenario: string; minPhotos: number } & (
  | {
      kind: 'faces'
      metrics: Partial<Record<QualityMetric, MetricGate>>
      minFalseSplitReduction?: number
    }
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

export type Ratio = { numerator: number; denominator: number; value: number | null }
export type Quality = Record<QualityMetric | 'ungrouped', Ratio>
export type Finding = { state: 'fail' | 'insufficient'; check: string; run?: Run }
export type PreparedPhoto = {
  photo: HeldOutPhoto
  decisions: Record<Run, ReadonlyMap<string, Decision>>
}
