import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'

const identityQueries: any[] = []
const faceQueries: any[] = []
const attempted: string[] = []
let identities: { id: string; userId: string; coverId: string | null }[] = []
let faces: { id: string; userId: string }[] = []
let onIdentityQuery: ((query: any) => typeof identities) | undefined
let onFaceQuery: ((query: any) => typeof faces) | undefined

mock.module('../../src/config/prisma.js', () => ({ prisma: {
  peopleIdentity: { findMany: async (query: unknown) => {
    identityQueries.push(query); return onIdentityQuery?.(query) ?? identities
  } },
  aiPeopleFace: { findMany: async (query: unknown) => {
    faceQueries.push(query); return onFaceQuery?.(query) ?? faces
  } },
} }))
mock.module('../../src/modules/ai/people-thumbnail-cache.js', () => ({
  peopleThumbnailCache: { getForFace: async (face: { faceId: string; userId: string; background: boolean }) => {
    assert.equal(face.background, true)
    attempted.push(face.faceId)
    if (['bad', 'retry-bad', 'retry-face'].includes(face.faceId)) throw new Error('unavailable')
  } },
}))

const { prepareCoverThumbnails, prepareThumbnails, startThumbnailWorker } =
  await import('../../src/modules/ai/people-thumbnail-worker.js')
const config = {} as Parameters<typeof prepareThumbnails>[0]

test('visible manual covers are bounded, scoped to their identity and advance past failures', async () => {
  identities = ['a', 'b', 'c', 'd'].map((id, index) => ({ id, userId: 'owner', coverId: index ? id : 'bad' }))
  faces = [{ id: 'bad', userId: 'owner' }, { id: 'b', userId: 'owner' }]
  const result = await prepareCoverThumbnails(config, 'previous')
  assert.deepEqual(result, { after: 'd', full: true, failed: true })
  assert.deepEqual(attempted, ['bad', 'b'])
  assert.equal(identityQueries[0].take, 4)
  assert.equal(identityQueries[0].where.hidden, false)
  assert.equal(identityQueries[0].where.id.gt, 'previous')
  assert.deepEqual(faceQueries[0].where.OR[0], {
    id: 'bad', userId: 'owner', ignored: false, cluster: { identityId: 'a' },
  })
  assert.equal(faceQueries[0].where.thumbnail, null)
  assert.equal(faceQueries[0].where.source.scope.ownerProfile.disposition.not, 'erasing')
})

test('empty cover pages do not query faces and ordinary sweeps advance despite failures', async () => {
  identities = []
  const previousQueries = faceQueries.length
  assert.deepEqual(await prepareCoverThumbnails(config, 'last'), { after: 'last', full: false, failed: false })
  assert.equal(faceQueries.length, previousQueries)
  faces = [{ id: 'retry-bad', userId: 'owner' }, { id: 'next', userId: 'owner' }]
  assert.deepEqual(await prepareThumbnails(config, ''), { after: 'next', full: false, failed: true })
})

test('failed crops back off across repeated sweeps and become eligible again', async () => {
  const originalNow = Date.now
  let now = 10_000
  Date.now = () => now
  try {
    faces = [{ id: 'retry-face', userId: 'retry-owner' }]
    assert.deepEqual(await prepareThumbnails(config, ''), {
      after: 'retry-face', full: false, failed: true,
    })
    assert.equal(faceQueries.at(-1)?.where.ignored, false, 'background sweeps never include ignored faces')
    assert.deepEqual(await prepareThumbnails(config, ''), {
      after: 'retry-face', full: false, failed: false,
    })
    assert.equal(attempted.filter(id => id === 'retry-face').length, 1)
    now += 60_000
    assert.deepEqual(await prepareThumbnails(config, ''), {
      after: 'retry-face', full: false, failed: true,
    })
    assert.equal(attempted.filter(id => id === 'retry-face').length, 2)
  } finally {
    Date.now = originalNow
  }
})

test('worker alternates full cover and ordinary pages and advances both cursors', async () => {
  const calls: string[] = []
  let done: () => void = () => {}
  const completed = new Promise<void>(resolve => { done = resolve })
  onIdentityQuery = query => {
    calls.push(`cover:${query.where.id.gt}`)
    return query.where.id.gt === ''
      ? ['a', 'b', 'c', 'd'].map(id => ({ id, userId: 'owner', coverId: id }))
      : []
  }
  onFaceQuery = query => {
    if (query.where.OR) return []
    calls.push(`sweep:${query.where.id.gt}`)
    if (query.where.id.gt !== '') { done(); return [] }
    return ['e', 'f', 'g', 'h'].map(id => ({ id, userId: 'owner' }))
  }
  startThumbnailWorker({ intervalMs: 60_000 } as typeof config)
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([completed, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('worker did not advance')), 3000)
    })])
    assert.deepEqual(calls, ['cover:', 'sweep:', 'cover:d', 'sweep:h'])
  } finally {
    clearTimeout(timeout)
    onIdentityQuery = undefined
    onFaceQuery = undefined
  }
})
