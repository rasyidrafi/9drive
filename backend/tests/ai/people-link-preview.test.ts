import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { Prisma } from '@prisma/client'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import type { PeopleConfig } from '../../src/modules/ai/people/config.js'
import { linkPreviewRequest } from '../../src/modules/ai/people/identity-contract.js'
import { previewLink } from '../../src/modules/ai/people/link-preview.js'

const userId = 'owner'
const profileId = 'a'.repeat(64)
const clusterId = '11111111-1111-4111-8111-111111111111'
const peerId = '22222222-2222-4222-8222-222222222222'
const identityId = '33333333-3333-4333-8333-333333333333'
const otherIdentityId = '44444444-4444-4444-8444-444444444444'
const revision = 8
const config = { spaces: [] } as unknown as PeopleConfig
const request = { userId, clusterId, identityId, revision, config }
const impact = { sourceFiles: 3n, targetFiles: 2n, overlap: 1n, uniqueFiles: 4n }

type Options = {
  veto?: boolean; coVisible?: boolean; linkedElsewhere?: boolean; hiddenSource?: boolean; hiddenTarget?: boolean;
  detached?: boolean; missingTarget?: boolean; unavailableSource?: boolean; indexing?: boolean
}

function fixture(options: Options = {}) {
  const queries: { sql: string; values: unknown[] }[] = []
  const target = { id: identityId, name: null, hidden: options.hiddenTarget ?? false, coverId: null }
  const sourceIdentity = options.hiddenSource || options.linkedElsewhere
    ? { ...target, id: otherIdentityId, hidden: options.hiddenSource ?? false } : null
  const clusters = [{ id: clusterId, profileId, provisional: false, identity: sourceIdentity,
    identityId: sourceIdentity?.id ?? null, separated: options.veto ? [peerId] : [] }]
  if (!options.detached) clusters.push({ id: peerId, profileId, provisional: false, identity: target, identityId, separated: [] })
  const sourceFace = { id: '1'.repeat(64), fileId: 'source-file', resultId: 'source-result', slot: 0,
    profileId, clusterId, frames: [0], rejections: [], confirmed: true, core: false, suggestion: null, alternative: null, skipped: false }
  const targetFace = { ...sourceFace, id: '2'.repeat(64), fileId: options.coVisible ? 'source-file' : 'target-file',
    resultId: 'target-result', slot: 1, clusterId: peerId }
  const faces = options.detached ? [sourceFace] : [sourceFace, targetFace]
  const sources = faces.filter(face => !options.unavailableSource || face.clusterId !== clusterId).map(face => ({
    id: face.resultId, fileId: face.fileId, status: 'active', date: new Date(0), version: new Date(0), saved: new Date(0),
    available: 1, ready: 0, deletedAt: null,
  }))
  const tx = {
    user: { findFirst: async () => ({ aiPeopleState: { enabled: true, revision }, aiVectorPolicy: { face: options.indexing ?? true } }) },
    aiCluster: { findMany: async ({ where }: { where: { userId: string; id?: { in: string[] } } }) => {
      assert.equal(where.userId, userId)
      return clusters.filter(cluster => where.id?.in.includes(cluster.id) ?? true)
    } },
    peopleIdentity: { findFirst: async ({ where }: { where: { userId: string; id: string } }) => {
      assert.deepEqual(where, { userId, id: identityId })
      return options.missingTarget ? null : target
    } },
    aiPeopleFace: { findMany: async ({ where }: { where: { userId: string; profileId?: string; id?: { in: string[] } } }) => {
      assert.equal(where.userId, userId)
      const ids = where.id?.in
      if (ids !== undefined) return faces.filter(face => ids.includes(face.id))
      assert.equal(where.profileId, profileId)
      return faces
    } },
    $queryRaw: async (head: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(head, ...values)
      if (!head.join('?').includes('WITH link_files AS')) return sources
      queries.push({ sql: query.sql, values: query.values })
      return [options.detached ? { sourceFiles: 3n, targetFiles: 0n, overlap: 0n, uniqueFiles: 3n } : impact]
    },
  } as unknown as Tx
  return { tx, queries }
}

test('link preview returns numeric counts of distinct live files, not observations', async () => {
  const { tx, queries } = fixture()
  assert.deepEqual(await previewLink(tx, request), { revision, sourceFiles: 3, targetFiles: 2, overlap: 1, uniqueFiles: 4, conflict: false })
  assert.equal(queries.length, 1)
  assert.match(queries[0].sql, /NOT a\.ignored/)
  assert.match(queries[0].sql, /GROUP BY a.file_id/)
  assert.match(queries[0].sql, /COUNT\(IF\(source_member AND target_member,1,NULL\)\)/)
  assert.ok(queries[0].values.includes(userId))
  assert.ok(queries[0].values.includes(identityId))
})

test('link preview checks same-profile vetoes, co-visible faces, and attempts to replace a link', async () => {
  const veto = await previewLink(fixture({ veto: true }).tx, request)
  const coVisible = await previewLink(fixture({ coVisible: true }).tx, request)
  assert.equal(veto.conflict, true)
  assert.equal(coVisible.conflict, true)
  const alreadyLinked = await previewLink(fixture({ linkedElsewhere: true }).tx, request)
  assert.equal(alreadyLinked.conflict, true)
})

test('detached nonhidden identities are valid preview targets with no existing files', async () => {
  const { tx } = fixture({ detached: true })
  assert.deepEqual(await previewLink(tx, request), { revision, sourceFiles: 3, targetFiles: 0, overlap: 0, uniqueFiles: 3, conflict: false })
})

test('hidden, foreign or unavailable selections have no impact response or count query', async () => {
  for (const options of [{ hiddenSource: true }, { hiddenTarget: true }, { missingTarget: true }, { unavailableSource: true }]) {
    const { tx, queries } = fixture(options)
    await assert.rejects(previewLink(tx, request), { code: 'PEOPLE_NOT_FOUND' })
    assert.equal(queries.length, 0)
  }
})

test('preview requires consent and a current explicit revision', async () => {
  const disabled = fixture({ indexing: false })
  const current = fixture()
  await assert.rejects(previewLink(disabled.tx, request), { code: 'PEOPLE_DISABLED' })
  await assert.rejects(previewLink(current.tx, { ...request, revision: 0 }), { code: 'PEOPLE_CONFLICT' })
  assert.equal(disabled.queries.length, 0)
  assert.equal(current.queries.length, 0)
  assert.equal(linkPreviewRequest.safeParse({ clusterId, identityId, revision }).success, true)
  assert.equal(linkPreviewRequest.safeParse({ clusterId, identityId }).success, false)
  assert.equal(linkPreviewRequest.safeParse({ clusterId, identityId, revision, userId }).success, false)
})
