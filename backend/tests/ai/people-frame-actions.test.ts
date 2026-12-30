import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { applyAction } from '../../src/modules/ai/people/actions.js'
import { parseFaceFrame } from '../../src/modules/ai/people-crop-identity.js'
import { editFrameFace, frameFaceAction, partitionFrame } from '../../src/modules/ai/people/frame-actions.js'
import { operationEntry, undoOperation } from '../../src/modules/ai/people/history.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { resultSourceVersion } from '../../src/modules/ai/result-source.js'
import { faceGrant, faceProfileId, faceQuality, faceVector } from './face-fixture.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'

const track = { frames: [0, 2, 5], sampleIndex: -1 }

test('isolating a track observation retains the original ID on the exact representative geometry', () => {
  assert.deepEqual(partitionFrame(track, { frameIndex: 5, representative: 2 }), {
    keep: [0, 2], child: [5], selectedChild: true, sampleIndex: 5,
  })
  assert.deepEqual(partitionFrame(track, { frameIndex: 2, representative: 2 }), {
    keep: [2], child: [0, 5], selectedChild: false, sampleIndex: 0,
  })
  assert.deepEqual(partitionFrame({ frames: [5], sampleIndex: 5 }, { frameIndex: 5, representative: 5 }), null)
  assert.throws(() => partitionFrame(track, { frameIndex: 4, representative: 2 }))
  assert.throws(() => partitionFrame(track, { frameIndex: 2, representative: 1 }))
})

test('an older inverse conflicts after frame isolation changes the saved observation', () => {
  const id = 'a'.repeat(64)
  const personId = '11111111-1111-4111-8111-111111111111'
  const source: Face = { id, fileId: 'file', resultId: 'result', slot: 0, space: faceProfileId, frames: [0, 1, 2],
    personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false }
  const before: Book = { people: { [personId]: { id: personId, name: null, hidden: false, coverId: null } }, faces: { [id]: source } }
  const active = new Set([id])
  const applied = applyAction(before, { action: { type: 'move', ids: [id], personId }, active })
  const entry = operationEntry(before, { after: applied })
  const current: Book = { ...applied, faces: { ...applied.faces, [id]: { ...applied.faces[id], frames: [0, 2] } } }

  assert.throws(() => undoOperation(current, { active, entry }), /a later frame edit changed this face/)
})

test('frame edit accepts only one authorized action target and numeric sample index', () => {
  const input = { frameIndex: 2, revision: 3, action: { type: 'ignore' } }
  assert.ok(frameFaceAction.safeParse(input).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, frames: [2, 5] }).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, frameIndex: '2' }).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, action: { type: 'restore', personId: 'last-owner' } }).success)
})

test('a nonrepresentative crop needs the exact saved box and exact manifest digest', () => {
  const box = [0.2, 0.3, 0.4, 0.7]
  const representative = { frameIndex: 0, box: [0.1, 0.1, 0.3, 0.4], score: 1, vector: faceVector(1), quality: faceQuality }
  const result = { faces: [{ ...representative, observations: [
    { frameIndex: representative.frameIndex, box: representative.box, score: representative.score },
    { frameIndex: 1, box, score: 0.8 },
  ] }] }
  const frameDigests = ['a', 'b', 'c'].map((digest, index) => ({ digest: digest.repeat(64), timestampMs: index * 250 }))
  assert.deepEqual(parseFaceFrame({ result, frameDigests, slot: 0 }), {
    frameIndex: representative.frameIndex, box: representative.box, digest: frameDigests[0]?.digest,
  })
  assert.deepEqual(parseFaceFrame({ result, frameDigests, slot: 0, frameIndex: 1 }), {
    frameIndex: 1, box, digest: frameDigests[1]?.digest,
  })
  assert.equal(parseFaceFrame({ result, frameDigests, slot: 0, frameIndex: 2 }), null)
  assert.equal(parseFaceFrame({ result, frameDigests: frameDigests.slice(0, 1), slot: 0, frameIndex: 1 }), null)
})

test('adaptive People sample expansion checks the pinned profile, full track, and short manifests', () => {
  const profile = {
    task: 'face.analysis', modelId: 'nine-drive/yunet-edgeface-s-gamma',
    modelRevision: 'yunet23mar-edgeface-s-gamma-v2', maxFrames: 12, sampling: 'face-adaptive-v2',
    adapter: 'yunet-edgeface-s-gamma-v1', releaseLock: 'edgeface-release-v2',
  }
  const box = [0.1, 0.1, 0.5, 0.5]
  const observations = [
    { frameIndex: 0, box, score: 0.8 },
    { frameIndex: 11, box, score: 1 },
  ]
  const result = { faces: [{ frameIndex: 11, box, score: 1, vector: faceVector(1), quality: faceQuality, observations }] }
  const frameDigests = Array.from({ length: 12 }, (_, timestampMs) => ({ digest: String(timestampMs).padStart(64, '0'), timestampMs }))
  assert.deepEqual(parseFaceFrame({ result, frameDigests, slot: 0, frameIndex: 0, profile }), {
    frameIndex: 0, box, digest: frameDigests[0]?.digest,
  })
  assert.equal(parseFaceFrame({ result, frameDigests: frameDigests.slice(0, 11), slot: 0, profile }), null)
  assert.equal(parseFaceFrame({ result: { faces: [{ ...result.faces[0], observations: [observations[0]] }] },
    frameDigests, slot: 0, profile }), null, 'the representative must be present in observations')
  assert.equal(parseFaceFrame({ result, frameDigests, slot: 0,
    profile: { ...profile, modelRevision: 'retired' } }), null, 'unknown profiles keep the four-frame ceiling')
})

for (const frameIndex of [0, 1]) {
  test(`ignoring and restoring frame ${frameIndex} leaves the other observation assigned`, async () => {
    await loadProfileCatalog()
    const userId = 'owner'
    const personId = 'old-person'
    const profileId = faceProfileId
    const file = { id: 'file', userId, status: 'active', deletedAt: null, mimeType: 'image/gif',
      connectedAccountId: 'account', provider: 's3' as const, providerFileId: 'object', sizeBytes: 12n,
      checksum: 'hash', compressedVersion: null }
    const frame = { frameIndex: 0, box: [0.1, 0.1, 0.5, 0.5], score: 1, vector: faceVector(1), quality: faceQuality }
    const other = { frameIndex: 1, box: [0.2, 0.2, 0.5, 0.5], score: 0.9 }
    const last = { frameIndex: 2, box: [0.25, 0.25, 0.55, 0.55], score: 0.8 }
    const completedAt = new Date()
    const result = { ...faceGrant, id: 'result', userId, fileId: file.id, profileId, job: { file }, completedAt,
      sourceVersion: resultSourceVersion(file), result: { faces: [{ ...frame, observations: [
        { frameIndex: frame.frameIndex, box: frame.box, score: frame.score }, other, last,
      ] }] },
      frameDigests: ['a', 'b', 'c'].map((digest, index) => ({ digest: digest.repeat(64), timestampMs: index * 250 })),
      peopleSource: { available: true, userId, resultId: 'result', profileId, fileId: file.id, version: completedAt } }
    const original = { id: 'original', userId, profileId, resultId: result.id, fileId: file.id, slot: 0,
      sampleIndex: -1, ignored: false, skipped: false, frames: [0, 1, 2], clusterId: personId, confirmed: true,
      core: true, quality: 1, evidenceKey: 'evidence', suggestion: null, alternative: null }
    type FaceFixture = Omit<typeof original, 'clusterId'> & { clusterId: string | null }
    const rows = new Map<string, FaceFixture>([[original.id, original]])
    const rejectionWrites: unknown[] = []
    const operationWrites: unknown[] = []
    const executedSql: string[] = []
    let hiddenPerson = false
    let revision = 4
    const tx = {
      async $queryRaw() { return [{ id: file.id }] },
      async $executeRaw(strings: TemplateStringsArray) { executedSql.push([...strings].join('')); return 0 },
      user: { async findFirst() { return { aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision } } } },
      aiOwnerProfile: { async findMany() { return [{ profileId, disposition: 'available', scopeEpoch: 0 }] } },
      aiResult: { async findMany() { return [result] } },
      aiPeopleFace: {
        async findMany({ where }: { where: { userId: string; profileId?: string; id: { in: string[] } } }) {
          return where.id.in.flatMap(id => {
            const row = rows.get(id)
            return row && row.userId === where.userId && (where.profileId === undefined || row.profileId === where.profileId)
              ? [{ ...row, rejections: [] }]
              : []
          })
        },
        async findFirst({ where }: { where: { id: string; userId: string } }) {
          const row = rows.get(where.id)
          return row && row.userId === where.userId
            ? { ...row, cluster: row.clusterId === null ? null : { identity: { hidden: hiddenPerson } }, source: { result } }
            : null
        },
        async create({ data }: { data: typeof original }) {
          const row = { ...data }
          rows.set(row.id, row)
          return row
        },
        async update({ where, data }: { where: { id: string }; data: Partial<typeof original> }) {
          Object.assign(rows.get(where.id)!, data)
        },
        async updateMany({ where, data }: { where: { id: string }; data: Partial<typeof original> }) {
          Object.assign(rows.get(where.id)!, data)
          return { count: 1 }
        },
      },
      aiPeopleRejection: { async findMany() { return [] }, async createMany({ data }: { data: unknown }) { rejectionWrites.push(data) } },
      aiPeopleOperation: {
        async create({ data }: { data: unknown }) { operationWrites.push(data) },
        async findFirst() { return null },
        async deleteMany() {},
      },
      peopleIdentity: { async updateMany() {} },
      aiPeopleWork: { async deleteMany() {} },
      aiPeopleQuestion: { async deleteMany() {} },
      aiPeopleState: { async update() { revision++ } },
    } as unknown as Tx
    const run = (id: string, type: 'ignore' | 'restore' | 'unassign', owner = userId, selectedFrame = frameIndex) => editFrameFace(tx, {
      config: { spaces: [] } as unknown as Parameters<typeof editFrameFace>[1]['config'],
      id, userId: owner, frameIndex: selectedFrame, revision, action: { type },
    })
    await assert.rejects(run(original.id, 'ignore', 'another-owner'))
    assert.equal(rows.size, 1)
    hiddenPerson = true
    const cropId = await run(original.id, 'ignore')
    const selected = [...rows.values()].find(row => row.frames.includes(frameIndex))!
    const remaining = [...rows.values()].find(row => row !== selected)!
    assert.equal(cropId, frameIndex === 0 ? remaining.id : null)
    assert.deepEqual(selected.frames, [frameIndex])
    assert.equal(selected.ignored, true)
    assert.equal(selected.clusterId, null)
    assert.equal(selected.skipped, false)
    assert.deepEqual(rejectionWrites, [])
    assert.equal(executedSql.some(sql => sql.includes('INSERT INTO ai_people_work')), false)
    assert.deepEqual(remaining.frames, frameIndex === 0 ? [1, 2] : [0, 2])
    assert.equal(remaining.clusterId, personId)
    assert.equal(remaining.confirmed, true)
    assert.equal(await run(selected.id, 'restore'), selected.id)
    assert.equal(selected.ignored, false)
    assert.equal(selected.skipped, false)
    assert.equal(selected.clusterId, null)
    assert.deepEqual(rejectionWrites, [])
    assert.equal(operationWrites.length, 2)
    const ignoreEntry = operationWrites[0] as { kind: string; entry: { before: { faces: Record<string, { ignored?: boolean }> }; after: { faces: Record<string, { ignored?: boolean }> } } }
    const restoreEntry = operationWrites[1] as { kind: string; entry: { before: { faces: Record<string, { ignored?: boolean }> }; after: { faces: Record<string, { ignored?: boolean }> } } }
    assert.equal(ignoreEntry.kind, 'ignore')
    assert.equal(ignoreEntry.entry.before.faces[selected.id]?.ignored, undefined)
    assert.equal(ignoreEntry.entry.after.faces[selected.id]?.ignored, true)
    assert.equal(restoreEntry.kind, 'restore')
    assert.equal(restoreEntry.entry.before.faces[selected.id]?.ignored, true)
    assert.equal(restoreEntry.entry.after.faces[selected.id]?.ignored, false)
    const dispositionInsert = executedSql.find(sql => sql.includes('INSERT INTO ai_people_work'))
    assert.ok(dispositionInsert?.includes('a.sample_index=-1 AND a.ignored=FALSE'))
    assert.equal(remaining.clusterId, personId)

    const frameConfig = { spaces: [] } as unknown as Parameters<typeof editFrameFace>[1]['config']
    const blockedHiddenAction = (action: { type: 'move'; personId: string } | { type: 'create'; name: string }) => editFrameFace(tx, {
      config: frameConfig, id: remaining.id, userId, frameIndex: remaining.frames[0]!, revision, action,
    })
    await assert.rejects(blockedHiddenAction({ type: 'move', personId: 'another-person' }))
    await assert.rejects(blockedHiddenAction({ type: 'create', name: 'Another person' }))

    const unassignedFrame = remaining.frames[0]!
    await run(remaining.id, 'unassign', userId, unassignedFrame)
    const unassigned = [...rows.values()].find(row => row.frames.includes(unassignedFrame) && row.clusterId === null)!
    assert.equal(unassigned.ignored, false)
    assert.deepEqual(rejectionWrites, [[{ userId, profileId, faceId: unassigned.id, clusterId: personId }]])
    assert.ok([...rows.values()].some(row => row !== unassigned && row.clusterId === personId))
    assert.equal(executedSql.filter(sql => sql.includes('INSERT INTO ai_people_work')).length, 2)

    const ignoredTrack = { ...original, id: 'ignored-track', ignored: true, frames: [0, 1, 2], clusterId: null,
      confirmed: false, core: false }
    rows.clear()
    rows.set(ignoredTrack.id, ignoredTrack)
    const priorRejectionCount = rejectionWrites.length
    await run(ignoredTrack.id, 'restore', userId, 1)
    const restoredFrame = [...rows.values()].find(row => row.frames.includes(1))!
    const ignoredSibling = [...rows.values()].find(row => row !== restoredFrame)!
    assert.equal(restoredFrame.ignored, false)
    assert.equal(restoredFrame.sampleIndex, 1)
    assert.deepEqual(ignoredSibling.frames, [0, 2])
    assert.equal(ignoredSibling.ignored, true)
    assert.equal(rejectionWrites.length, priorRejectionCount)
    assert.equal(operationWrites.length, 3)
  })
}
