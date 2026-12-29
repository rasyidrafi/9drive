import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'

const queries: any[] = []
const generated: string[] = []
let onIdentity: ((query: any) => any[]) | undefined
let onFace: ((query: any) => any[]) | undefined
mock.module('../../src/config/prisma.js', () => ({ prisma: {
  peopleIdentity: { findMany: async (query: any) => onIdentity?.(query) ?? [] },
  aiPeopleFace: { findMany: async (query: any) => {
    queries.push(query)
    if (onFace) return onFace(query)
    return query.where.OR.filter((face: { id: string }) => face.id !== 'already-cached')
  } },
} }))
mock.module('../../src/modules/ai/people-thumbnail-cache.js', () => ({
  peopleThumbnailCache: { getForFace: async (face: { faceId: string; background: boolean }) => {
    assert.equal(face.background, true)
    generated.push(face.faceId)
    if (face.faceId === 'retry-hint') throw new Error('unavailable')
  } },
}))

const { deferThumbnailHint, hintVisibleCovers, takeThumbnailHints, hasThumbnailHints } =
  await import('../../src/modules/ai/people-thumbnail-hints.js')
const { prepareHintedThumbnails, startThumbnailWorker } = await import('../../src/modules/ai/people-thumbnail-worker.js')

test('hints deduplicate by owner, bound memory and expire', () => {
  const original = Date.now
  let now = 1_000
  Date.now = () => now
  try {
    hintVisibleCovers('owner', Array.from({ length: 300 }, (_, i) => String(i)))
    hintVisibleCovers('owner', ['0'])
    assert.equal(takeThumbnailHints(300).length, 256)
    assert.equal(hasThumbnailHints(), false)
    hintVisibleCovers('owner', ['0'])
    assert.equal(hasThumbnailHints(), false)
    now += 60_001
    hintVisibleCovers('other', ['0'])
    assert.deepEqual(takeThumbnailHints(4), [{ id: '0', userId: 'other' }])
  } finally { Date.now = original }
})

test('hinted work queries only a bounded owner-scoped batch of missing crops', async () => {
  hintVisibleCovers('owner', ['a', 'a', 'already-cached', 'b', 'c', 'd'])
  assert.equal(await prepareHintedThumbnails({} as Parameters<typeof prepareHintedThumbnails>[0]), false)
  assert.deepEqual(queries[0].where.OR, [
    { id: 'a', userId: 'owner' }, { id: 'already-cached', userId: 'owner' },
    { id: 'b', userId: 'owner' }, { id: 'c', userId: 'owner' },
  ])
  assert.equal(queries[0].take, 4)
  assert.equal(queries[0].where.thumbnail, null)
  assert.equal(queries[0].where.source.scope.owner.user.aiVectorPolicy.face, true)
  assert.deepEqual(generated, ['a', 'b', 'c'])
  assert.equal(hasThumbnailHints(), true)
})

test('failed visible hints return after the worker backoff without tight retries', async () => {
  const originalNow = Date.now
  let now = 10_000
  Date.now = () => now
  try {
    hintVisibleCovers('retry-owner', ['retry-hint'])
    assert.equal(await prepareHintedThumbnails({} as Parameters<typeof prepareHintedThumbnails>[0]), true)
    assert.equal(hasThumbnailHints(), false)
    assert.deepEqual(takeThumbnailHints(4), [])
    now += 59_999
    assert.equal(hasThumbnailHints(), false)
    now += 1
    assert.equal(hasThumbnailHints(), true)
    assert.equal(await prepareHintedThumbnails({} as Parameters<typeof prepareHintedThumbnails>[0]), true)
    assert.deepEqual(generated.filter(id => id === 'retry-hint'), ['retry-hint', 'retry-hint'])
  } finally {
    Date.now = originalNow
  }
})

test('deferred failures do not block fresh covers and have a bounded lifetime', () => {
  const originalNow = Date.now
  let now = originalNow()
  Date.now = () => now
  try {
    hintVisibleCovers('sustained-failure-owner', Array.from({ length: 300 }, (_, i) => `failure-${i}`))
    const failures = takeThumbnailHints(300)
    assert.equal(failures.length, 256)
    for (const hint of failures) {
      deferThumbnailHint({ userId: hint.userId, id: hint.id, retryAt: now + 7_200_000 })
    }

    hintVisibleCovers('fresh-cover-owner', ['fresh-cover'])
    assert.deepEqual(takeThumbnailHints(1), [{ id: 'fresh-cover', userId: 'fresh-cover-owner' }])

    now += 60 * 60_000 + 1
    hintVisibleCovers('after-expiry-owner', ['after-expiry-cover'])
    assert.deepEqual(takeThumbnailHints(1), [
      { id: 'after-expiry-cover', userId: 'after-expiry-owner' },
    ])
  } finally {
    Date.now = originalNow
  }
})

test('hint query failures are requeued after a bounded delay', async () => {
  const originalNow = Date.now
  let now = 20_000
  Date.now = () => now
  onFace = () => { throw new Error('unavailable') }
  try {
    hintVisibleCovers('query-retry-owner', ['query-retry-hint'])
    await assert.rejects(prepareHintedThumbnails({} as Parameters<typeof prepareHintedThumbnails>[0]))
    assert.equal(hasThumbnailHints(), false)
    now += 60_000
    assert.equal(hasThumbnailHints(), true)
    onFace = () => []
    assert.equal(await prepareHintedThumbnails({} as Parameters<typeof prepareHintedThumbnails>[0]), false)
  } finally {
    Date.now = originalNow
    onFace = undefined
  }
})

test('hints share worker turns with both sweeps', async () => {
  takeThumbnailHints(256)
  const calls: string[] = []
  let done: () => void = () => {}
  const completed = new Promise<void>(resolve => { done = resolve })
  const completeWhenAllRun = () => { if (calls.length === 3) done() }
  onIdentity = () => {
    calls.push('cover')
    completeWhenAllRun()
    return ['a', 'b', 'c', 'd'].map(id => ({ id, userId: 'owner', coverId: id }))
  }
  onFace = query => {
    if (query.where.OR) {
      if (query.where.OR[0]?.cluster) return []
      calls.push('hint')
    } else {
      calls.push('sweep')
    }
    completeWhenAllRun()
    return query.where.OR ? [] : ['e', 'f', 'g', 'h'].map(id => ({ id, userId: 'owner' }))
  }
  hintVisibleCovers('owner', ['priority'])
  startThumbnailWorker({ intervalMs: 60_000 } as Parameters<typeof startThumbnailWorker>[0])
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([completed, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('worker did not process hints')), 3000)
    })])
    assert.deepEqual(calls, ['hint', 'cover', 'sweep'])
  } finally {
    clearTimeout(timeout)
    onIdentity = undefined
    onFace = undefined
  }
})
