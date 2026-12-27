import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  createVectorIndexApi, createVectorIndexSettings, vectorPolicyChanged,
} from '../../src/modules/ai/vector-index-settings.ts'

const off = { image: false, face: false }
const status = (policy = off) => ({ healthy: true, indexed: 3, pending: 1, failed: 2, points: 8, policy, lastSyncAt: '2026-01-01T00:00:00.000Z' })

test('index retry addresses one retained profile and refreshes coverage without changing consent', async () => {
  const calls = []
  const scope = { profileId: 'profile/a', retainIndex: true, state: 'failed', indexed: 3, pending: 1, failed: 2, cleanupPending: 0 }
  const settings = createVectorIndexSettings(createVectorIndexApi(async (path, options) => {
    calls.push([path, options.method ?? 'GET', options.body])
    if (options.method === 'POST') return { profileId: scope.profileId, queued: true }
    return { ...status(), profiles: [scope] }
  }))
  await settings.refresh()
  await settings.retryProfile(scope.profileId)
  assert.deepEqual(calls, [
    ['/system/ai/vector/status', 'GET', undefined],
    ['/system/ai/vector/profiles/profile%2Fa/retry', 'POST', '{}'],
    ['/system/ai/vector/status', 'GET', undefined],
  ])
  assert.equal(settings.getSnapshot().notice, 'retry-queued')
  assert.deepEqual(settings.getSnapshot().status.profiles, [scope])
})
const httpError = (status) => Object.assign(new Error('Unavailable'), { status })

test('vector settings uses uncached status and the two-field policy contract', async () => {
  let policy = off
  const calls = []
  const api = createVectorIndexApi(async (path, options) => {
    calls.push([path, options])
    if (options.method === 'PUT') return (policy = JSON.parse(options.body))
    return status(policy)
  })
  const { signal } = new AbortController()
  assert.deepEqual(await api.status(signal), status())
  assert.deepEqual(await api.save({ image: false, face: true, extra: true }, signal), { image: false, face: true })
  assert.deepEqual(calls, [
    ['/system/ai/vector/status', { signal, cache: 'no-store' }],
    ['/system/ai/vector/policy', { signal, method: 'PUT', body: '{"image":false,"face":true}' }],
  ])
})

test('status 404 hides the optional settings even after they were available', async () => {
  let hasFeature = true
  const settings = createVectorIndexSettings(createVectorIndexApi(async () => {
    if (!hasFeature) throw httpError(404)
    return status()
  }))
  await settings.refresh()
  assert.equal(settings.getSnapshot().phase, 'ready')
  hasFeature = false
  await settings.refresh()
  assert.deepEqual(settings.getSnapshot(), { phase: 'disabled', status: null, draft: null, notice: null })
  assert.equal(settings.withdrawBoth(), undefined)
})

test('no writes before explicit save; an unhealthy index still accepts separate consent and withdrawal', async () => {
  let policy = off
  const writes = []
  let reads = 0
  const settings = createVectorIndexSettings(createVectorIndexApi(async (_path, options) => {
    if (options.method === 'PUT') {
      policy = JSON.parse(options.body)
      writes.push(policy)
      return policy
    }
    reads++
    return { ...status(policy), healthy: false, lastSyncAt: null }
  }))
  assert.equal(settings.save(), undefined)
  await settings.refresh()
  assert.deepEqual(settings.getSnapshot().draft, off)
  settings.setConsent('face', true)
  assert.equal(vectorPolicyChanged(settings.getSnapshot()), true)
  assert.deepEqual(writes, [])
  await settings.save()
  assert.deepEqual(writes, [{ image: false, face: true }])
  assert.equal(reads, 2)
  settings.setConsent('image', true)
  await settings.save()
  settings.setConsent('face', false)
  await settings.save()
  assert.deepEqual(writes, [{ image: false, face: true }, { image: true, face: true }, { image: true, face: false }])
  assert.equal(settings.getSnapshot().notice, 'withdrawn')
  assert.equal(vectorPolicyChanged(settings.getSnapshot()), false)
})

test('failed reload discards drafts and prevents stale writes except explicit withdrawal of both', async () => {
  let policy = { image: true, face: false }
  let failStatus = false
  const writes = []
  const settings = createVectorIndexSettings(createVectorIndexApi(async (_path, options) => {
    if (options.method === 'PUT') {
      policy = JSON.parse(options.body)
      writes.push(policy)
      return policy
    }
    if (failStatus) throw httpError(503)
    return status(policy)
  }))
  await settings.refresh()
  settings.setConsent('face', true)
  failStatus = true
  await settings.refresh()
  assert.deepEqual(settings.getSnapshot(), { phase: 'failed', status: status({ image: true, face: false }), draft: null, notice: null })
  settings.setConsent('face', true)
  assert.equal(settings.save(), undefined)
  assert.deepEqual(writes, [])
  await settings.withdrawBoth()
  assert.deepEqual(writes, [off])
  assert.deepEqual(settings.getSnapshot(), { phase: 'failed', status: status(off), draft: null, notice: 'withdrawn' })
  failStatus = false
  await settings.refresh()
  assert.deepEqual(settings.getSnapshot().draft, off)
  assert.equal(settings.save(), undefined)
})

test('an unconfirmed withdrawal is not shown as saved and cannot be retried as a stale partial write', async () => {
  const previous = status({ image: true, face: true })
  let writes = 0
  const settings = createVectorIndexSettings(createVectorIndexApi(async (_path, options) => {
    if (options.method === 'PUT') {
      writes++
      return previous.policy // The response did not confirm the requested withdrawal.
    }
    return previous
  }))
  await settings.refresh()
  settings.setConsent('face', false)
  await settings.save()
  assert.deepEqual(settings.getSnapshot(), { phase: 'failed', status: previous, draft: null, notice: 'unconfirmed' })
  assert.equal(settings.save(), undefined)
  assert.equal(writes, 1)
})

test('malformed status is treated as a failed load, never as unchecked consent', async () => {
  const invalidStatuses = [null, 1, { ...status(), policy: {} }, { ...status(), policy: null },
    { ...status(), indexed: '3' }, { ...status(), pending: -1 }, { ...status(), lastSyncAt: 'not a date' }]
  for (const payload of invalidStatuses) {
    const settings = createVectorIndexSettings(createVectorIndexApi(async () => payload))
    await settings.refresh()
    assert.deepEqual(settings.getSnapshot(), { phase: 'failed', status: null, draft: null, notice: null })
  }
})

test('cancelled requests cannot replace newer status', async () => {
  let finish
  let firstSignal
  const settings = createVectorIndexSettings(createVectorIndexApi(async (_path, { signal }) => {
    if (firstSignal) return status()
    firstSignal = signal
    return new Promise((resolve) => { finish = resolve })
  }))
  const first = settings.refresh()
  settings.cancel()
  assert.equal(firstSignal.aborted, true)
  await settings.refresh()
  finish(status({ image: true, face: true }))
  await first
  assert.deepEqual(settings.getSnapshot().draft, off)
})
