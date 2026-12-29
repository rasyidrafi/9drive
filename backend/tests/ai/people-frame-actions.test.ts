import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { parseFaceFrame } from '../../src/modules/ai/people-crop-identity.js'
import { editFrameFace, frameFaceAction, partitionFrame } from '../../src/modules/ai/people/frame-actions.js'

import type { Tx } from '../../src/modules/ai/people-repository.js'
import { loadProfileCatalog } from '../../src/modules/ai/profile-catalog.js'
import { resultSourceVersion } from '../../src/modules/ai/result-source.js'
import { faceGrant, faceProfileId } from './face-fixture.js'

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

test('frame edit accepts only one authorized action target and numeric sample index', () => {
  const input = { frameIndex: 2, revision: 3, action: { type: 'ignore' } }
  assert.ok(frameFaceAction.safeParse(input).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, frames: [2, 5] }).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, frameIndex: '2' }).success)
  assert.ok(!frameFaceAction.safeParse({ ...input, action: { type: 'restore', personId: 'last-owner' } }).success)
})

test('a nonrepresentative crop needs the exact saved box and exact manifest digest', () => {
  const box = [0.2, 0.3, 0.4, 0.7]
  const representative = { frameIndex: 0, box: [0.1, 0.1, 0.3, 0.4] }
  const result = { faces: [{ ...representative, observations: [representative, { frameIndex: 1, box }] }] }
  const frameDigests = ['a', 'b', 'c'].map((digest, index) => ({ digest: digest.repeat(64), timestampMs: index * 250 }))
  assert.deepEqual(parseFaceFrame({ result, frameDigests, slot: 0 }), {
    ...representative, digest: frameDigests[0]?.digest,
  })
  assert.deepEqual(parseFaceFrame({ result, frameDigests, slot: 0, frameIndex: 1 }), {
    frameIndex: 1, box, digest: frameDigests[1]?.digest,
  })
  assert.equal(parseFaceFrame({ result, frameDigests, slot: 0, frameIndex: 2 }), null)
  assert.equal(parseFaceFrame({ result, frameDigests: frameDigests.slice(0, 1), slot: 0, frameIndex: 1 }), null)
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
    const frame = { frameIndex: 0, box: [0.1, 0.1, 0.5, 0.5] }
    const other = { frameIndex: 1, box: [0.2, 0.2, 0.5, 0.5] }
    const completedAt = new Date()
    const result = { ...faceGrant, id: 'result', userId, fileId: file.id, profileId, job: { file }, completedAt,
      sourceVersion: resultSourceVersion(file), result: { faces: [{ ...frame, observations: [frame, other] }] },
      frameDigests: ['a', 'b'].map((digest, index) => ({ digest: digest.repeat(64), timestampMs: index * 250 })),
      peopleSource: { available: true, userId, resultId: 'result', profileId, fileId: file.id, version: completedAt } }
    const original = { id: 'original', userId, profileId, resultId: result.id, fileId: file.id, slot: 0,
      sampleIndex: -1, ignored: false, skipped: false, frames: [0, 1], clusterId: personId, confirmed: true,
      core: true, quality: 1, evidenceKey: 'evidence', suggestion: null, alternative: null }
    const rows = new Map([[original.id, original]])
    let revision = 4
    const tx = {
      async $queryRaw() { return [{ id: file.id }] },
      async $executeRaw() { return 0 },
      user: { async findFirst() { return { aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision } } } },
      aiOwnerProfile: { async findUnique() { return { disposition: 'available', scopeEpoch: 0 } } },
      aiResult: { async findFirst() { return result } },
      aiPeopleFace: {
        async findFirst({ where }: { where: { id: string; userId: string } }) {
          const row = rows.get(where.id)
          return row && row.userId === where.userId ? { ...row, source: { result } } : null
        },
        async create({ data }: { data: typeof original }) {
          const row = { ...data, ignored: false }
          rows.set(row.id, row)
          return row
        },
        async update({ where, data }: { where: { id: string }; data: Partial<typeof original> }) {
          Object.assign(rows.get(where.id)!, data)
        },
      },
      aiPeopleRejection: { async findMany() { return [] }, async createMany() {} },
      peopleIdentity: { async updateMany() {} },
      aiPeopleWork: { async deleteMany() {} },
      aiPeopleState: { async update() { revision++ } },
    } as unknown as Tx
    const run = (id: string, type: 'ignore' | 'restore', owner = userId) => editFrameFace(tx, {
      config: { spaces: [] } as unknown as Parameters<typeof editFrameFace>[1]['config'],
      id, userId: owner, frameIndex, revision, action: { type },
    })
    await assert.rejects(run(original.id, 'ignore', 'another-owner'))
    assert.equal(rows.size, 1)
    const cropId = await run(original.id, 'ignore')
    const selected = [...rows.values()].find(row => row.frames.includes(frameIndex))!
    const remaining = [...rows.values()].find(row => row.frames.includes(1 - frameIndex))!
    assert.equal(cropId, frameIndex === 0 ? remaining.id : null)
    assert.deepEqual(selected.frames, [frameIndex])
    assert.equal(selected.ignored, true)
    assert.equal(selected.clusterId, null)
    assert.deepEqual(remaining.frames, [1 - frameIndex])
    assert.equal(remaining.clusterId, personId)
    assert.equal(remaining.confirmed, true)
    assert.equal(await run(selected.id, 'restore'), selected.id)
    assert.equal(selected.ignored, false)
    assert.equal(selected.skipped, false)
    assert.equal(selected.clusterId, null)
    assert.equal(remaining.clusterId, personId)
  })
}
