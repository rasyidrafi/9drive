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
  } },
}))

const { hintVisibleCovers, takeThumbnailHints, hasThumbnailHints } =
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

test('hints share worker turns with both sweeps', async () => {
  takeThumbnailHints(256)
  const calls: string[] = []
  let done: () => void = () => {}
  const completed = new Promise<void>(resolve => { done = resolve })
  onIdentity = () => {
    calls.push('cover')
    return ['a', 'b', 'c', 'd'].map(id => ({ id, userId: 'owner', coverId: id }))
  }
  onFace = query => {
    if (query.where.OR) {
      if (query.where.OR[0]?.cluster) return []
      calls.push('hint')
      done()
      return []
    }
    calls.push('sweep')
    return ['e', 'f', 'g', 'h'].map(id => ({ id, userId: 'owner' }))
  }
  hintVisibleCovers('owner', ['priority'])
  startThumbnailWorker({ intervalMs: 60_000 } as Parameters<typeof startThumbnailWorker>[0])
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([completed, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('worker did not process hints')), 3000)
    })])
    assert.deepEqual(calls, ['cover', 'sweep', 'hint'])
  } finally {
    clearTimeout(timeout)
    onIdentity = undefined
    onFace = undefined
  }
})
