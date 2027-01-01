import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertCostCapture,
  assertScenarioExpectation,
  compactObservationReport,
  EVENT_MODE_POLICY_ID,
  FROZEN_BASELINE_POLICY_ID,
  localFixtureRecipe,
  localFixtureScenarios,
  type LocalFixtureScenario,
  type ScenarioObservation,
  probeLocalVideoFixtureSupport,
  runScenarioObservation,
  validateLocalFixtureScenario,
} from './adaptive-face-local-fixtures.js'

const assetRoot = await mkdtemp(join(tmpdir(), 'adaptive-face-baseline-'))
afterAll(async () => {
  await rm(assetRoot, { recursive: true, force: true })
})
const hasVideoFixtureSupport = await probeLocalVideoFixtureSupport()
const observations = new Map<string, Promise<ScenarioObservation>>()

function scenario(id: string): LocalFixtureScenario {
  const found = localFixtureScenarios.find((entry) => entry.id === id)
  if (!found) throw new Error(`Unknown local fixture scenario: ${id}`)
  return found
}

function observe(id: string): Promise<ScenarioObservation> {
  const existing = observations.get(id)
  if (existing) return existing
  const running = runScenarioObservation(scenario(id), assetRoot)
  observations.set(id, running)
  return running
}

function maybeLog(observation: ScenarioObservation): void {
  if (process.env.NINE_DRIVE_ADAPTIVE_BASELINE_REPORT === '1')
    console.log(JSON.stringify(compactObservationReport(observation), null, 2))
}

test('recipe keeps frozen baseline and future event-mode expectations separate', () => {
  assert.equal(localFixtureRecipe.frozenBaselineCommit, '51105b53')
  for (const entry of localFixtureScenarios) {
    assert.ok(entry.expectations[FROZEN_BASELINE_POLICY_ID])
    assert.ok(entry.expectations[EVENT_MODE_POLICY_ID])
    assert.notEqual(
      JSON.stringify(entry.expectations[FROZEN_BASELINE_POLICY_ID]),
      JSON.stringify(entry.expectations[EVENT_MODE_POLICY_ID]),
    )
  }
})

test('recipe events align with declared display boundaries and rendered states', () => {
  for (const entry of localFixtureScenarios) validateLocalFixtureScenario(entry)
  const intermediate = scenario('video-intermediate-brief-event')
  const event = intermediate.events[0]
  assert.ok(event)
  assert.equal(event.startMs, 2500)
  assert.equal(event.endMs, 2600)
  assert.equal(event.frameIndex, 25)
  assert.throws(
    () =>
      validateLocalFixtureScenario({
        ...intermediate,
        events: [{ ...event, endMs: 2700 }],
      }),
    /expected beta/,
  )
})

test('every frozen baseline scenario matches its recipe expectation and cost capture', async () => {
  for (const entry of localFixtureScenarios) {
    if (entry.format === 'mp4' && !hasVideoFixtureSupport) continue
    const observation = await observe(entry.id)
    assertScenarioExpectation(entry, FROZEN_BASELINE_POLICY_ID, observation)
    assertCostCapture(observation)
    maybeLog(observation)
  }
})

test('frozen baseline misses brief GIF and WebP events while filling the budget with stable views', async () => {
  for (const id of ['gif-brief-event', 'webp-brief-event']) {
    const observation = await observe(id)
    const event = observation.events['brief-subject']
    assert.ok(event)
    assert.equal(event.sampled, 'missed')
    assert.equal(event.delivered, 'missed')
    assert.equal(event.missStage, 'not-sampled')
    assert.equal(event.reachability.status, 'measured')
    if (event.reachability.status === 'measured')
      assert.equal(event.reachability.value, 'decoded-reachable')
    assert.equal(observation.sampled.reachableDisplays.status, 'measured')
    if (observation.sampled.reachableDisplays.status === 'measured')
      assert.equal(observation.sampled.reachableDisplays.value, 30)
    assert.equal(observation.sampled.frameCount, 12)
    assert.deepEqual(observation.selection.deliveredTimestampsMs, [
      0, 200, 500, 800, 1000, 1300, 1600, 1900, 2100, 2400, 2700, 2900,
    ])
    assert.equal(observation.sameViewDeliveredFrames, 12)
    assert.equal(observation.redundantSameViewFrames, 11)
  }
})

test('frozen baseline drops a returning identical animation state during selection', async () => {
  for (const id of ['gif-reappearance', 'webp-reappearance']) {
    const observation = await observe(id)
    const event = observation.events['return-to-alpha']
    assert.ok(event)
    assert.equal(event.sampled, 'observed')
    assert.equal(event.delivered, 'missed')
    assert.equal(event.missStage, 'selection')
    assert.deepEqual(observation.sampled.timestampsMs, [0, 100, 200])
    assert.deepEqual(observation.selection.deliveredTimestampsMs, [0, 100])
    assert.equal(observation.redundantSameViewFrames, 0)
  }
})

test.skipIf(!hasVideoFixtureSupport)(
  'frozen baseline samples only the opening frame of a short video and misses a later event',
  async () => {
    const observation = await observe('video-short-brief-event')
    const event = observation.events['brief-subject']
    assert.ok(event)
    assert.equal(event.sampled, 'missed')
    assert.equal(event.delivered, 'missed')
    assert.equal(event.reachability.status, 'unavailable')
    assert.equal(observation.sampled.reachableDisplays.status, 'unavailable')
    assert.deepEqual(observation.sampled.timestampsMs, [0])
    assert.deepEqual(observation.selection.deliveredTimestampsMs, [0])
    assert.equal(observation.metrics.localRangeRequests.status, 'measured')
    assert.ok(
      observation.metrics.localRangeRequests.status === 'measured' &&
        observation.metrics.localRangeRequests.value >= 1,
    )
  },
)

test.skipIf(!hasVideoFixtureSupport)(
  'frozen baseline misses an intermediate decoded video event between targets',
  async () => {
    const observation = await observe('video-intermediate-brief-event')
    const event = observation.events['brief-subject']
    assert.ok(event)
    assert.equal(event.sampled, 'missed')
    assert.equal(event.delivered, 'missed')
    assert.equal(event.expectedState, 'beta')
    assert.equal(event.missStage, 'not-sampled')
    assert.equal(event.reachability.status, 'inferred')
    if (event.reachability.status === 'inferred')
      assert.equal(event.reachability.value, 'decoded-reachable')
    assert.deepEqual(observation.sampled.timestampsMs, [0, 2000, 4000])
    assert.deepEqual(observation.selection.deliveredTimestampsMs, [0, 2000, 4000])
    assert.deepEqual(observation.selection.deliveredStates, ['alpha', 'alpha', 'alpha'])
    assert.equal(observation.redundantSameViewFrames, 2)
  },
)

test.skipIf(!hasVideoFixtureSupport)(
  'frozen baseline returns redundant stable video targets and misses a brief event',
  async () => {
    const observation = await observe('video-static-redundant-brief-event')
    const event = observation.events['brief-subject']
    assert.ok(event)
    assert.equal(event.sampled, 'missed')
    assert.equal(event.delivered, 'missed')
    assert.equal(event.reachability.status, 'inferred')
    assert.equal(observation.selection.deliveredTimestampsMs.length, 10)
    assert.deepEqual(observation.selection.deliveredStates, Array(10).fill('alpha'))
    assert.equal(observation.sameViewDeliveredFrames, 10)
    assert.equal(observation.redundantSameViewFrames, 9)
  },
)

test('local baseline cost capture distinguishes measured, inferred, and unavailable metrics', async () => {
  for (const entry of localFixtureScenarios) {
    if (entry.format === 'mp4' && !hasVideoFixtureSupport) continue
    const observation = await observe(entry.id)
    assertCostCapture(observation)
    assert.equal(observation.metrics.samplingMs.status, 'measured')
    assert.equal(observation.metrics.selectionMs.status, 'measured')
    assert.equal(observation.metrics.outputFrames.status, 'measured')
    assert.equal(observation.metrics.deliveredFrames.status, 'measured')
    assert.equal(observation.metrics.encodeOperations.status, 'inferred')
    assert.equal(observation.metrics.decodedFrames.status, 'unavailable')
    assert.equal(observation.metrics.nativeHelperPeakRssBytes.status, 'unavailable')
    assert.ok(
      observation.metrics.peakRssBytes.status === 'measured' ||
        observation.metrics.peakRssBytes.status === 'unavailable',
    )
  }
})
