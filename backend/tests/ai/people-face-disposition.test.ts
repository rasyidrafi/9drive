import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { transitionFaces } from '../../src/modules/ai/people/face-disposition.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'

const faceId = 'a'.repeat(64)
const scope = { userId: 'owner', profileId: 'profile' }

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: faceId, ...scope, resultId: 'result', fileId: 'file', slot: 0, sampleIndex: -1,
    clusterId: 'person', confirmed: true, core: true, quality: 0.9, evidenceKey: 'evidence',
    frames: [], suggestion: null, alternative: null, skipped: false, ignored: false,
    rejections: [], ...overrides,
  }
}

function makeTx(rows: ReturnType<typeof row>[]) {
  const writes: Record<string, unknown[]> = {
    face: [], rejection: [], work: [], cover: [], question: [],
  }
  const tx = {
    aiPeopleFace: {
      async findMany() { return rows },
      async updateMany(args: unknown) { writes.face.push(args); return { count: 1 } },
    },
    aiPeopleRejection: { async createMany(args: unknown) { writes.rejection.push(args) } },
    aiPeopleWork: { async deleteMany(args: unknown) { writes.work.push(args) } },
    peopleIdentity: { async updateMany(args: unknown) { writes.cover.push(args) } },
    aiPeopleQuestion: { async deleteMany(args: unknown) { writes.question.push(args) } },
  } as unknown as Tx
  return { tx, writes }
}

test('ignore clears the observation assignment, pending work, cover and questions without rejection evidence', async () => {
  const { tx, writes } = makeTx([row({ rejections: [{ clusterId: 'other' }] })])
  const result = await transitionFaces(tx, { ...scope, ids: [faceId], action: 'ignore' })
  assert.deepEqual(result, { restoredIds: [], affectedPersonIds: ['person'] })
  assert.deepEqual(writes.face, [{ where: { ...scope, id: faceId, resultId: 'result', fileId: 'file', slot: 0,
    clusterId: 'person', ignored: false }, data: { clusterId: null, confirmed: false, core: false,
    suggestion: null, alternative: null, skipped: false, ignored: true } }])
  assert.deepEqual(writes.rejection, [])
  assert.deepEqual(writes.work, [{ where: { ...scope, faceId: { in: [faceId] } } }])
  assert.deepEqual(writes.cover, [{ where: { userId: scope.userId, coverId: { in: [faceId] } }, data: { coverId: null } }])
  assert.deepEqual(writes.question, [{ where: { ...scope, OR: [
    { firstId: { in: ['person'] } }, { secondId: { in: ['person'] } },
  ] } }])
})

test('restore returns ignored observations to unassigned and unassign preserves a rejection only for the old person', async () => {
  const ignored = makeTx([row({ clusterId: null, confirmed: false, core: false, ignored: true })])
  const restored = await transitionFaces(ignored.tx, { ...scope, ids: [faceId], action: 'restore' })
  assert.deepEqual(restored, { restoredIds: [faceId], affectedPersonIds: [] })
  assert.equal((ignored.writes.face[0] as { data: { ignored: boolean } }).data.ignored, false)
  assert.deepEqual(ignored.writes.rejection, [])

  const unassigned = makeTx([row({ rejections: [{ clusterId: 'other' }] })])
  const result = await transitionFaces(unassigned.tx, { ...scope, ids: [faceId], action: 'unassign' })
  assert.deepEqual(result, { restoredIds: [faceId], affectedPersonIds: ['person'] })
  assert.deepEqual(unassigned.writes.rejection, [{ data: [{ ...scope, faceId, clusterId: 'person' }], skipDuplicates: true }])
  assert.equal((unassigned.writes.face[0] as { data: { ignored: boolean } }).data.ignored, false)
})

test('disposition transitions reject stale state and cross-owner IDs before writing', async () => {
  const active = makeTx([row({ ignored: false })])
  await assert.rejects(transitionFaces(active.tx, { ...scope, ids: [faceId], action: 'restore' }), /not ignored/)
  assert.deepEqual(active.writes.face, [])

  const absent = makeTx([])
  await assert.rejects(transitionFaces(absent.tx, { ...scope, userId: 'another-owner', ids: [faceId], action: 'ignore' }), /not found/)
  assert.deepEqual(absent.writes.face, [])

  await assert.rejects(transitionFaces(active.tx, { ...scope, ids: [faceId, faceId], action: 'ignore' }), /unique/)
})
