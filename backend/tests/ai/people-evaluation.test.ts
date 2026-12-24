import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluatePeopleQuality, type SpaceEvaluation, type SpaceEvaluationGate } from '../../src/modules/ai/people/evaluation'

const photo = (id: string) => ({ id, ownerId: 'synthetic-owner', sessionId: `session-${id}`, duplicateGroupId: `copy-${id}` })
const label = (faceId: string, identityId: string) => ({ faceId, identityId })
const assigned = (faceId: string, personId: string) => ({ kind: 'automatic' as const, faceId, personId })
const review = (faceId: string, candidateCount: number) => ({ kind: 'review' as const, faceId, candidateCount })
const checked = () => ({ checks: 2, violations: 0 })
const r = (numerator: number, denominator: number, value: number | null) => ({ numerator, denominator, value })

function fixture(): { input: SpaceEvaluation; gate: SpaceEvaluationGate } {
  return {
    input: {
      space: 'synthetic-v1-8d', calibration: [photo('calibration')], corrections: [photo('corrected')],
      heldOut: [
        {
          ...photo('group-1'), scenarios: ['difficult', 'group'], labels: [label('a1', 'a'), label('b1', 'b')],
          baseline: [assigned('b1', 'x'), assigned('a1', 'x')], adaptive: [assigned('a1', 'a'), assigned('b1', 'b')]
        },
        {
          ...photo('solo'), scenarios: ['difficult'], labels: [label('a2', 'a')],
          baseline: [assigned('a2', 'y')], adaptive: [assigned('a2', 'a')]
        },
        {
          ...photo('group-2'), scenarios: ['difficult', 'group'], labels: [label('b2', 'b'), label('c1', 'c')],
          baseline: [review('b2', 2), { kind: 'unassigned', faceId: 'c1' }], adaptive: [assigned('b2', 'b'), review('c1', 1)]
        },
        { ...photo('without-faces'), scenarios: ['no-face'], labels: [], baseline: [], adaptive: [] }
      ],
      safety: {
        baseline: { manualDecision: checked(), crossOwner: checked() },
        adaptive: { manualDecision: checked(), crossOwner: checked() }
      }
    },
    gate: {
      space: 'synthetic-v1-8d', minPhotos: 4, minCalibrationPhotos: 1, minCorrectionPhotos: 1,
      metrics: {
        falseMerge: { minDenominator: 1, limit: 0 }, falseSplit: { minDenominator: 2, limit: 0 },
        automaticCoverage: { minDenominator: 5, limit: 0.8 }, reviewPer100: { minDenominator: 5, limit: 20 }
      },
      minFalseSplitReduction: 1, minSafetyChecks: { manualDecision: 2, crossOwner: 2 },
      scenarios: [
        { scenario: 'difficult', kind: 'faces', minPhotos: 3, metrics: { falseSplit: { minDenominator: 2, limit: 0 } }, minFalseSplitReduction: 1 },
        { scenario: 'group', kind: 'faces', minPhotos: 2, metrics: { automaticCoverage: { minDenominator: 4, limit: 0.75 } } },
        { scenario: 'no-face', kind: 'noFaces', minPhotos: 1 }
      ]
    }
  }
}

test('reports exact paired metrics, scenarios and evidence without mutating fixtures', () => {
  const { input, gate } = fixture()
  const before = structuredClone({ input, gate })
  const report = evaluatePeopleQuality([input], [gate])
  assert.deepEqual({ input, gate }, before)
  assert.equal(report.status, 'pass')
  const [space] = report.spaces
  assert.deepEqual(space.partitionPhotos, { calibration: 1, corrections: 1 })
  assert.deepEqual(space.baseline, {
    falseMerge: r(1, 1, 1), falseSplit: r(2, 2, 1), automaticCoverage: r(3, 5, 0.6),
    reviewPer100: r(2, 5, 40), ungrouped: r(2, 5, 0.4)
  })
  assert.deepEqual(space.adaptive, {
    falseMerge: r(0, 2, 0), falseSplit: r(0, 2, 0), automaticCoverage: r(4, 5, 0.8),
    reviewPer100: r(1, 5, 20), ungrouped: r(1, 5, 0.2)
  })
  assert.deepEqual(space.adaptiveMinusBaseline,
    { falseMerge: -1, falseSplit: -1, automaticCoverage: 0.2, reviewPer100: -20, ungrouped: -0.2 })
  const [difficult, group, noFace] = space.scenarios
  assert.deepEqual(difficult.adaptive.falseSplit, r(0, 2, 0))
  assert.deepEqual(group.baseline.falseSplit, r(1, 1, 1))
  assert.deepEqual(group.adaptive.falseMerge, r(0, 1, 0))
  assert.deepEqual(noFace.adaptive.automaticCoverage, r(0, 0, null))
  assert.equal(noFace.photos, 1)
  assert.deepEqual(space.safety.adaptive.crossOwner, r(0, 2, 0))
})

test('does not pool identities or groups across owners or metrics across spaces', () => {
  const { input, gate } = fixture()
  input.heldOut = [...input.heldOut, {
    ...photo('different-owner'), ownerId: 'second-owner', scenarios: ['difficult'], labels: [label('a1', 'a')],
    baseline: [assigned('a1', 'x')], adaptive: [assigned('a1', 'a')]
  }]
  const secondSpace = 'synthetic-v2-8d'
  const report = evaluatePeopleQuality([input, { ...input, space: secondSpace }], [gate, {
    ...gate, space: secondSpace, metrics: { ...gate.metrics, automaticCoverage: { minDenominator: 6, limit: 0.9 } }
  }])
  assert.deepEqual(report.spaces.map(space => space.status), ['pass', 'fail'])
  assert.deepEqual(report.spaces[0].baseline.falseMerge, r(1, 1, 1))
  assert.deepEqual(report.spaces[0].adaptive.falseSplit, r(0, 2, 0))
  assert.equal(report.status, 'fail')
})

test('zero merge evidence, small samples, or absent required scenarios/spaces cannot pass', () => {
  const { input, gate } = fixture()
  input.heldOut = input.heldOut.filter(p => p.labels.length).map(p => ({
    ...p, baseline: p.labels.map(face => ({ faceId: face.faceId, kind: 'unassigned' }))
  }))
  gate.metrics.falseSplit.minDenominator = 3
  input.corrections = []
  input.safety.baseline.manualDecision = { checks: 0, violations: 0 }
  const report = evaluatePeopleQuality([input], [gate, { ...gate, space: 'absent' }])
  assert.equal(report.status, 'insufficient')
  const [space, absent] = report.spaces
  assert.equal(absent.status, 'insufficient')
  assert.deepEqual(space.baseline.falseMerge, r(0, 0, null))
  assert.deepEqual(space.baseline.falseSplit, r(2, 2, 1))
  assert.equal(space.adaptiveMinusBaseline.falseMerge, null)
  assert.equal(space.scenarios.find(s => s.scenario === 'no-face')?.status, 'insufficient')
  assert.ok(space.findings.some(f => f.check === 'correctionPhotos'))
  assert.ok(space.findings.some(f => f.check === 'falseSplitReduction' && f.state === 'insufficient'))
  assert.deepEqual(space.safety.baseline.manualDecision, r(0, 0, null))
})

test('regression and observed safety violations fail; neither can be averaged away', () => {
  const { input, gate } = fixture()
  input.heldOut = input.heldOut.map(p => ({ ...p, adaptive: p.baseline }))
  input.safety.adaptive.crossOwner = { checks: 1, violations: 1 }
  input.safety.baseline.manualDecision = { checks: 2, violations: 1 }
  const report = evaluatePeopleQuality([input], [gate])
  const failures = report.spaces[0].findings.filter(f => f.state === 'fail').map(f => f.check)
  assert.equal(report.status, 'fail')
  assert.deepEqual(failures, ['falseMerge', 'falseSplit', 'automaticCoverage', 'reviewPer100', 'falseSplitReduction', 'manualDecision', 'crossOwner'])
})

test('an always-abstain adaptive run has no merge evidence and fails the coverage limit', () => {
  const { input, gate } = fixture()
  input.heldOut = input.heldOut.map(p => ({ ...p, adaptive: p.labels.map(({ faceId }) => ({ faceId, kind: 'unassigned' })) }))
  const { status, spaces: [space] } = evaluatePeopleQuality([input], [gate])
  assert.equal(status, 'fail')
  assert.deepEqual(space.adaptive.falseMerge, r(0, 0, null))
  assert.deepEqual(space.adaptive.automaticCoverage, r(0, 5, 0))
  assert.ok(space.findings.some(f => f.check === 'automaticCoverage' && f.state === 'fail'))
})

test('rejects photo, capture-session and near-duplicate leakage including across spaces', () => {
  const { input, gate } = fixture()
  const heldOut = input.heldOut[0]
  assert.throws(() => evaluatePeopleQuality([{ ...input, corrections: [heldOut] }], [gate]), /photo leakage/)
  assert.throws(() => evaluatePeopleQuality([{ ...input, corrections: [{ ...photo('other'), sessionId: heldOut.sessionId }] }], [gate]), /session leakage/)
  const space = 'another-space'
  assert.throws(() => evaluatePeopleQuality([input, {
    ...input, space, heldOut: [], calibration: [{ ...photo('other'), duplicateGroupId: heldOut.duplicateGroupId }]
  }], [gate, { ...gate, space }]), /near-duplicate photo leakage/)
  assert.throws(() => evaluatePeopleQuality([{ ...input, heldOut: [heldOut, { ...heldOut, id: 'copy' }] }], [gate]), /duplicate group repeated/)
  const { calibration, corrections } = input
  assert.throws(() => evaluatePeopleQuality([{ ...input, calibration: [{ ...calibration[0], sessionId: corrections[0].sessionId }] }], [gate]), /session leakage/)
})

test('rejects incomplete, duplicate, or unlabeled decisions (including no-face output)', () => {
  const { input, gate } = fixture()
  const [first, , , empty] = input.heldOut
  const evaluatePhoto = (p: typeof first) => evaluatePeopleQuality([{ ...input, heldOut: [p] }], [gate])
  assert.throws(() => evaluatePhoto({ ...first, adaptive: [] }), /cover exactly/)
  assert.throws(() => evaluatePhoto({ ...first, baseline: [assigned('a1', 'x'), assigned('a1', 'x')] }), /duplicate or invalid decision face/)
  assert.throws(() => evaluatePhoto({ ...first, baseline: [assigned('a1', 'x'), assigned('other', 'x')] }), /unlabeled face/)
  assert.throws(() => evaluatePhoto({ ...first, baseline: [review('a1', 0), assigned('b1', 'x')] }), /invalid decision/)
  assert.throws(() => evaluatePhoto({ ...empty, adaptive: [assigned('phantom', 'x')] }), /cover exactly/)
  assert.throws(() => evaluatePhoto({ ...first, scenarios: ['no-face'] }), /do not match scenario kind/)
})

test('rejects unconfigured slices, empty gates, nonsensical thresholds and impossible audit counts', () => {
  const { input, gate } = fixture()
  assert.throws(() => evaluatePeopleQuality([], []), /missing space gates/)
  assert.throws(() => evaluatePeopleQuality([input], [{ ...gate, scenarios: [] }]), /missing scenario gates/)
  assert.throws(() => evaluatePeopleQuality([input], [{ ...gate, scenarios: gate.scenarios.slice(1) }]), /unconfigured scenario/)
  assert.throws(() => evaluatePeopleQuality([input], [{ ...gate, minFalseSplitReduction: NaN }]), /invalid false split reduction/)
  assert.throws(() => evaluatePeopleQuality([input], [{ ...gate, minSafetyChecks: { ...gate.minSafetyChecks, crossOwner: 0 } }]), /invalid safety minimum/)
  gate.metrics.falseMerge.minDenominator = 0
  assert.throws(() => evaluatePeopleQuality([input], [gate]), /invalid metric gate/)
  gate.metrics.falseMerge.minDenominator = 1
  input.safety.baseline.crossOwner = { checks: 1, violations: 2 }
  assert.throws(() => evaluatePeopleQuality([input], [gate]), /invalid safety evidence/)
})
