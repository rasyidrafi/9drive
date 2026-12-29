import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { applyAction } from '../../src/modules/ai/people/actions.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import { undoPlan } from '../../src/modules/ai/people/identity-edits.js'
import { historyStatus } from '../../src/modules/ai/people/operations.js'
import { saveDormantRejections, type Tx } from '../../src/modules/ai/people-repository.js'
import type { PeopleConfig } from '../../src/modules/ai/people/config.js'
import { faceData } from '../../src/modules/ai/people/storage-rows.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const personA = '11111111-1111-4111-8111-111111111111'
const personB = '22222222-2222-4222-8222-222222222222'
const faceId = '1'.repeat(64)
const memberId = '2'.repeat(64)

function face(id: string, personId: string | null, overrides: Partial<Face> = {}): Face {
  return {
    id,
    fileId: `file-${id}`,
    resultId: `result-${id}`,
    slot: 0,
    space: 'profile',
    personId,
    confirmed: false,
    rejected: [],
    suggestion: null,
    skipped: false,
    ...overrides,
  }
}

function person(id: string) {
  return { id, name: null, hidden: false, coverId: null }
}

test('undoing a merge restores an ignored face rejection without restoring its other decisions', () => {
  const dormant = face(faceId, personA, {
    ignored: true,
    confirmed: true,
    core: true,
    rejected: [personB],
    suggestion: personB,
    alternative: personB,
  })
  const sourceMember = face(memberId, personB)
  const before: Book = {
    people: { [personA]: person(personA), [personB]: person(personB) },
    faces: { [dormant.id]: dormant, [sourceMember.id]: sourceMember },
  }
  const merge = { personId: personA, sourceId: personB }
  const after = applyAction(before, { action: { type: 'merge', ...merge }, active: new Set([memberId]) })
  const entry = operationEntry(before, { after, merge })

  assert.deepEqual(after.faces[faceId].rejected, [personA])
  assert.deepEqual(entry.merge?.dormantRejections, [faceId])

  const undone = undoOperation(after, { active: new Set([memberId]), entry })
  const restored = applyAction(undone, {
    action: { type: 'restore', ids: [faceId] },
    active: new Set([memberId]),
    ignored: new Set([faceId]),
  })

  assert.equal(undone.faces[faceId].ignored, true)
  assert.equal(undone.faces[faceId].personId, null)
  assert.equal(undone.faces[faceId].confirmed, false)
  assert.equal(undone.faces[faceId].core, false)
  assert.equal(undone.faces[faceId].suggestion, null)
  assert.equal(undone.faces[faceId].alternative, null)
  assert.deepEqual(undone.faces[faceId].rejected, [personB])
  assert.equal(restored.faces[faceId].ignored, false)
  assert.equal(restored.faces[faceId].personId, null)
  assert.equal(restored.faces[faceId].suggestion, null)
  assert.deepEqual(restored.faces[faceId].rejected, [personB])
})

test('an older face undo conflicts after a later ignore disposition', () => {
  const initial: Book = {
    people: { [personA]: person(personA) },
    faces: { [faceId]: face(faceId, null) },
  }
  const active = new Set([faceId])
  const moved = applyAction(initial, { action: { type: 'move', ids: [faceId], personId: personA }, active })
  const oldUndo = operationEntry(initial, { after: moved })
  const ignored = applyAction(moved, { action: { type: 'ignore', ids: [faceId] }, active })

  assert.throws(() => undoOperation(ignored, { active: new Set(), entry: oldUndo }), /later Ignore or Restore changed this face/)
})

test('Ignore and Restore entries are non-undoable and history status reports the boundary', async () => {
  const initial: Book = { people: {}, faces: { [faceId]: face(faceId, null) } }
  const active = new Set([faceId])
  const ignored = applyAction(initial, { action: { type: 'ignore', ids: [faceId] }, active })
  const ignoreEntry = { ...operationEntry(initial, { after: ignored }), profileId: 'profile', activeFaceIds: [faceId] }
  const restored = applyAction(ignored, {
    action: { type: 'restore', ids: [faceId] }, active: new Set(), ignored: new Set([faceId]),
  })
  const restoreEntry = { ...operationEntry(ignored, { after: restored }), profileId: 'profile', activeFaceIds: [] }

  assert.throws(() => undoOperation(ignored, { active: new Set(), entry: ignoreEntry }), /Ignore and Restore changes cannot be undone/)
  assert.throws(() => undoOperation(restored, { active, entry: ignoreEntry }), /Ignore and Restore changes cannot be undone/)
  assert.throws(() => undoOperation(restored, { active, entry: restoreEntry }), /Ignore and Restore changes cannot be undone/)

  const tx = {
    async $queryRaw() { return [] },
    aiPeopleFace: { async findMany() { return [] } },
    aiCluster: { async findMany() { return [] } },
    aiPeopleOperation: {
      async findMany() { return [{ kind: 'restore', createdAt: new Date() }] },
      async findFirst() { return { entry: restoreEntry } },
    },
  } as unknown as Tx
  const config = { spaces: [] } as unknown as PeopleConfig
  const status = await historyStatus(tx, {
    userId: 'owner',
    validate: entry => undoPlan(tx, { userId: 'owner', config, entry }),
  })

  assert.equal(status.canUndo, false)
  assert.match(status.undoConflict ?? '', /Ignore and Restore changes cannot be undone/)
  await assert.rejects(undoPlan(tx, { userId: 'owner', config, entry: restoreEntry }), /Ignore and Restore changes cannot be undone/)
})

test('undo restores a trashed merge rejection through scoped local data without saving face decisions', async () => {
  const ignoredId = '3'.repeat(64)
  const sourceMember = face(memberId, personB)
  const ignored = face(ignoredId, null, { ignored: true, rejected: [personB] })
  const before: Book = {
    people: { [personA]: person(personA), [personB]: person(personB) },
    faces: { [sourceMember.id]: sourceMember, [ignored.id]: ignored },
  }
  const merge = { personId: personA, sourceId: personB }
  const merged = applyAction(before, { action: { type: 'merge', ...merge }, active: new Set([memberId]) })
  const entry = {
    ...operationEntry(before, { after: merged, merge }),
    profileId: 'profile',
    activeFaceIds: [memberId],
  }
  const userId = 'owner'
  const version = new Date('2027-01-01T00:00:00.000Z')
  const activeRow = { ...faceData(userId, merged.faces[memberId]!), userId, profileId: 'profile', sampleIndex: -1,
    rejections: [] }
  const ignoredRow = { ...faceData(userId, merged.faces[ignoredId]!), userId, profileId: 'profile', sampleIndex: -1,
    rejections: [{ clusterId: personA }] }
  const rejectionWrites: unknown[] = []
  const faceUpdates: unknown[] = []
  const tx = {
    async $queryRaw() {
      return [{ id: activeRow.resultId, fileId: activeRow.fileId, version, status: 'active', deletedAt: null,
        date: version, saved: version, available: 1, ready: 0 }]
    },
    aiPeopleFace: {
      async findMany({ where }: { where: Record<string, unknown> }) {
        if (Object.hasOwn(where, 'id')) return [ignoredRow]
        if (Object.hasOwn(where, 'resultId')) return [activeRow]
        return [activeRow, ignoredRow]
      },
      async updateMany(args: unknown) { faceUpdates.push(args); return { count: 1 } },
    },
    aiCluster: { async findMany() {
      return [{ id: personA, userId, profileId: 'profile', identityId: null, identity: null,
        provisional: false, separated: [] }]
    } },
    aiPeopleRejection: {
      async deleteMany(args: unknown) { rejectionWrites.push(args) },
      async createMany(args: unknown) { rejectionWrites.push(args) },
    },
  } as unknown as Tx
  const config = { spaces: [] } as unknown as PeopleConfig

  const result = await undoPlan(tx, { userId, config, entry })

  assert.equal(result.plan.after.faces[memberId]?.personId, personB)
  assert.equal(result.plan.after.faces[ignoredId], undefined)
  assert.deepEqual(result.plan.dormantRejections?.map(change => [change.before.rejected, change.after.rejected]), [[[personA], [personB]]])
  await saveDormantRejections(tx, { userId, profileId: 'profile', changes: result.plan.dormantRejections ?? [] })
  assert.deepEqual(faceUpdates, [])
  assert.deepEqual(rejectionWrites, [
    { where: { userId, profileId: 'profile', faceId: ignoredId, clusterId: { in: [personA] } } },
    { data: [{ userId, profileId: 'profile', faceId: ignoredId, clusterId: personB }] },
  ])
})
