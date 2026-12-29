import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { lockDispositionTargets } from '../../src/modules/ai/people/disposition-lock.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'

const userId = 'owner'
const profileId = 'face-profile'
const faceA = 'a'.repeat(64)
const faceB = 'b'.repeat(64)

function generation(id: string, overrides: Partial<{
  resultId: string; fileId: string; profileId: string; slot: number; sampleIndex: number
}> = {}) {
  return {
    id, resultId: 'result-a', fileId: 'file-a', profileId, slot: 0, sampleIndex: -1, ...overrides,
  }
}

function fixture({ generations, current }: {
  generations: ReturnType<typeof generation>[]
  current: ReturnType<typeof generation>[]
}) {
  const queries: string[] = []
  let call = 0
  const tx = {
    async $queryRaw(strings: TemplateStringsArray) {
      queries.push(strings.join(' '))
      call++
      return call === 1 ? generations : current
    },
  } as unknown as Tx
  return { tx, queries }
}

test('locks current observation generations and allows archived profile edits', async () => {
  const rows = [generation(faceA), generation(faceB, { resultId: 'result-b', fileId: 'file-b', slot: 1 })]
  const { tx, queries } = fixture({ generations: rows, current: rows })

  await lockDispositionTargets(tx, { userId, profileId, ids: [faceB, faceA] })

  assert.equal(queries.length, 2)
  assert.match(queries[0]!, /FROM ai_people_faces/)
  assert.match(queries[0]!, /ORDER BY id FOR UPDATE/)
  assert.match(queries[1]!, /JOIN ai_people_sources/)
  assert.match(queries[1]!, /JOIN ai_results/)
  assert.match(queries[1]!, /JOIN files/)
  assert.match(queries[1]!, /p\.disposition IN \('available','archived'\)/)
  assert.match(queries[1]!, /JOIN ai_vector_policies/)
  assert.match(queries[1]!, /ORDER BY a\.id FOR SHARE/)
})

test('rejects the whole selection when any source is stale or no longer consented', async () => {
  const { tx } = fixture({
    generations: [generation(faceA), generation(faceB)],
    current: [generation(faceA)],
  })

  await assert.rejects(
    lockDispositionTargets(tx, { userId, profileId, ids: [faceA, faceB] }),
    error => error instanceof Error && 'code' in error && error.code === 'PEOPLE_CONFLICT',
  )
})

test('rejects an observation whose locked generation no longer matches its current source row', async () => {
  const { tx } = fixture({
    generations: [generation(faceA)],
    current: [generation(faceA, { resultId: 'replacement-result', fileId: 'replacement-file' })],
  })

  await assert.rejects(
    lockDispositionTargets(tx, { userId, profileId, ids: [faceA] }),
    error => error instanceof Error && 'code' in error && error.code === 'PEOPLE_CONFLICT',
  )
})

test('rejects selections outside the requested owner profile before source validation', async () => {
  const { tx, queries } = fixture({ generations: [], current: [] })

  await assert.rejects(
    lockDispositionTargets(tx, { userId, profileId: 'other-profile', ids: [faceA] }),
    error => error instanceof Error && 'code' in error && error.code === 'PEOPLE_NOT_FOUND',
  )
  assert.equal(queries.length, 1)
})

test('does not issue locking reads for an empty selection and rejects duplicate IDs', async () => {
  const { tx, queries } = fixture({ generations: [], current: [] })

  await lockDispositionTargets(tx, { userId, profileId, ids: [] })
  await assert.rejects(lockDispositionTargets(tx, { userId, profileId, ids: [faceA, faceA] }))
  assert.equal(queries.length, 0)
})
