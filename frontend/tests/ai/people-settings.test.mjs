import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  canChangePeopleSettings, createPeopleSettings,
} from '../../src/modules/ai/people/settings-state.ts'
import { createPeopleSettingsApi } from '../../src/modules/ai/people/settings-api.ts'
import { createVectorIndexApi, createVectorIndexSettings } from '../../src/modules/ai/vector-index-settings.ts'

const status = (overrides = {}) => ({
  enabled: false, indexing: false, revision: 7, pending: 1, failed: 2, processed: 3, review: 4,
  lastSyncAt: null, pendingIndex: 0, workerAvailable: true, healthy: true, canUndo: false, undoConflict: null, history: [], mergeQuestions: [], ...overrides,
})
const httpError = (status) => Object.assign(new Error('Request failed'), { status })
const mockSettings = (fetchJson) => createPeopleSettings(createPeopleSettingsApi({ fetchJson }))

test('People settings uses owner-scoped, uncached status and revision-guarded action bodies', async () => {
  const calls = []
  const api = createPeopleSettingsApi({ fetchJson: async (path, options) => {
    calls.push([path, options])
    return options.method ? { revision: 10 } : status()
  } })
  const { signal } = new AbortController()
  assert.deepEqual(await api.status({ signal }), status())
  for (const action of ['enable', 'disable']) await api.mutate({ action, revision: 7, signal })
  await assert.rejects(api.mutate({ action: 'reset', revision: 7, signal }), /Choose a grouping scope/)
  await api.mutate({ action: 'reset', revision: 7, signal, groupingScope: { scope: 'profile', profileId: 'model-s' } })
  await api.mutate({ action: 'retry', revision: 7, signal, groupingScope: { scope: 'all' } })
  assert.deepEqual(calls, [
    ['/system/ai/people/status', { signal, cache: 'no-store' }],
    ['/system/ai/people/policy', { signal, method: 'PUT', body: '{"enabled":true,"revision":7}' }],
    ['/system/ai/people/policy', { signal, method: 'PUT', body: '{"enabled":false,"revision":7}' }],
    ['/system/ai/people/reset', { signal, method: 'POST', body: '{"revision":7,"scope":"profile","profileId":"model-s"}' }],
    ['/system/ai/people/retry', { signal, method: 'POST', body: '{"revision":7,"scope":"all"}' }],
  ])
})

test('indexing alone never opts in; cancelling or refreshing discards People confirmation', async () => {
  let current = status()
  const mutations = []
  const settings = mockSettings(async (_path, options) => {
    if (!options.method) return current
    const payload = JSON.parse(options.body)
    mutations.push(payload)
    current = { ...current, enabled: payload.enabled, revision: current.revision + 1 }
    return { revision: current.revision }
  })
  await settings.refresh()
  settings.open('enable')
  assert.equal(settings.getSnapshot().confirmation, null)
  current = { ...current, indexing: true }
  await settings.refresh()
  assert.equal(settings.getSnapshot().status.enabled, false)
  settings.open('enable')
  assert.equal(settings.getSnapshot().confirmation, 'enable')
  settings.close()
  await settings.confirm()
  settings.open('enable')
  await settings.refresh()
  await settings.confirm()
  assert.deepEqual(mutations, [])
  settings.open('enable')
  await Promise.all([settings.confirm(), settings.confirm()])
  assert.deepEqual(mutations, [{ enabled: true, revision: 7 }])
  assert.equal(settings.getSnapshot().notice, 'enable')
  assert.equal(settings.getSnapshot().status.enabled, true)
})

test('vector withdrawal invalidates open People consent before the write, then rereads authoritative status', async () => {
  let face = true
  let completeWithdrawal
  const vector = createVectorIndexSettings(createVectorIndexApi(async (_path, options) => {
    if (options.method === 'PUT') {
      await new Promise((resolve) => { completeWithdrawal = resolve })
      face = false
      throw httpError(503) // The server may have saved a withdrawal even though the request failed.
    }
    return { policy: { image: false, face }, healthy: true, indexed: 0, pending: 0, failed: 0, points: 0, lastSyncAt: null }
  }))
  await vector.refresh()
  let reads = 0
  const settings = mockSettings(async (_path, options) => {
    assert.equal(options.method, undefined, 'never send People consent implicitly')
    reads++
    return status({ indexing: face })
  })
  const unsubscribe = settings.watchIndexConsent(vector)
  await new Promise(setImmediate)
  settings.open('enable')
  assert.equal(settings.getSnapshot().confirmation, 'enable')
  vector.setConsent('face', false)
  assert.equal(settings.getSnapshot().confirmation, 'enable', 'unsaved drafts are not policy changes')
  const withdraw = vector.save()
  assert.equal(settings.getSnapshot().indexUpdating, true)
  assert.equal(settings.getSnapshot().confirmation, null)
  await settings.confirm()
  assert.equal(reads, 1)
  completeWithdrawal()
  await withdraw
  assert.equal(reads, 2)
  assert.equal(settings.getSnapshot().indexUpdating, false)
  assert.equal(settings.getSnapshot().status.indexing, false)
  assert.equal(canChangePeopleSettings(settings.getSnapshot(), 'enable'), false)
  unsubscribe()
})

test('blocked grouping can be disabled or reset, but failed work requires both consents', async () => {
  const writes = []
  let current = status({ enabled: true, indexing: false })
  const settings = mockSettings(async (path, options) => {
    if (!options.method) return current
    writes.push([path, JSON.parse(options.body)])
    current = { ...current, enabled: false, revision: current.revision + 1 }
    return { revision: current.revision }
  })
  await settings.refresh()
  assert.equal(canChangePeopleSettings(settings.getSnapshot(), 'retry'), false)
  settings.open('disable')
  await settings.confirm()
  settings.open('reset')
  assert.equal(writes.length, 1, 'reset requires affirmative confirmation even when People is off')
  await settings.confirm()
  assert.equal(writes.length, 1, 'reset never defaults to all models')
  await settings.confirm({ scope: 'all' })
  assert.deepEqual(writes, [
    ['/system/ai/people/policy', { enabled: false, revision: 7 }],
    ['/system/ai/people/reset', { revision: 8, scope: 'all' }],
  ])
  assert.equal(settings.getSnapshot().notice, 'reset')
})

test('a conflict reloads status but never repeats a retry without fresh confirmation', async () => {
  const writes = []
  let current = status({ enabled: true, indexing: true })
  const settings = mockSettings(async (_path, options) => {
    if (!options.method) return current
    const { revision } = JSON.parse(options.body)
    writes.push(revision)
    if (revision !== current.revision) throw httpError(409)
    current = { ...current, failed: 0, revision: 9 }
    return { revision: 9 }
  })
  await settings.refresh()
  settings.open('retry')
  current = { ...current, revision: 8 }
  await settings.confirm({ scope: 'profile', profileId: 'model-s' })
  assert.equal(settings.getSnapshot().notice, 'conflict')
  assert.equal(settings.getSnapshot().status.revision, 8)
  await settings.confirm({ scope: 'profile', profileId: 'model-s' })
  assert.deepEqual(writes, [7])
  settings.open('retry')
  await settings.confirm({ scope: 'profile', profileId: 'model-s' })
  assert.deepEqual(writes, [7, 8])
  assert.equal(settings.getSnapshot().notice, 'retry')
  assert.equal(canChangePeopleSettings(settings.getSnapshot(), 'retry'), false)
})

test('404 clears status and disables actions, including when deployment changes during a write', async () => {
  const missing = mockSettings(async () => { throw httpError(404) })
  await missing.refresh()
  assert.equal(missing.getSnapshot().phase, 'disabled')
  assert.equal(missing.getSnapshot().status, null)

  const removed = mockSettings(async (_path, options) => {
    if (options.method) throw httpError(404)
    return status({ enabled: true, indexing: true })
  })
  await removed.refresh()
  removed.open('reset')
  await removed.confirm({ scope: 'all' })
  assert.deepEqual(removed.getSnapshot(), missing.getSnapshot())
  assert.equal(canChangePeopleSettings(removed.getSnapshot(), 'reset'), false)
})

test('malformed responses cannot confirm a mutation or permit stale writes', async () => {
  let malformedStatus = false
  const settings = mockSettings(async (_path, options) => {
    if (options.method) {
      malformedStatus = true
      return {}
    }
    return malformedStatus ? status({ indexing: undefined }) : status({ indexing: true })
  })
  await settings.refresh()
  settings.open('enable')
  await settings.confirm()
  assert.equal(settings.getSnapshot().notice, 'unconfirmed')
  assert.equal(settings.getSnapshot().phase, 'failed')
  assert.equal(canChangePeopleSettings(settings.getSnapshot(), 'enable'), false)
  assert.equal(canChangePeopleSettings(settings.getSnapshot(), 'reset'), false)
})

test('superseded and canceled reads cannot replace fresh People status', async () => {
  let resolveFirst
  let firstSignal
  const settings = mockSettings(async (_path, { signal }) => {
    if (firstSignal) return status({ revision: 9 })
    firstSignal = signal
    return new Promise((resolve) => { resolveFirst = resolve })
  })
  const stale = settings.refresh()
  settings.cancel()
  await settings.refresh()
  resolveFirst(status({ enabled: true }))
  await stale
  assert.equal(firstSignal.aborted, true)
  assert.equal(settings.getSnapshot().status.revision, 9)
  assert.equal(settings.getSnapshot().status.enabled, false)
})
