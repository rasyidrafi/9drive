import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Prisma } from '@prisma/client'
import { hasIncompleteIndex, reconcileAvailabilityPage } from '../../src/modules/ai/people-source-work.js'
import { operationEntry } from '../../src/modules/ai/people/history.js'
import { faceData } from '../../src/modules/ai/people/storage-rows.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import type { Book, Face } from '../../src/modules/ai/people/types.js'
import { faceProfileId } from './face-fixture.js'

let peopleSync: typeof import('../../src/modules/ai/people-sync.js') | null = null
let peopleLinkageSync: typeof import('../../src/modules/ai/people-linkage-sync.js') | null = null

beforeAll(async () => {
  process.env.DATABASE_URL ??= 'mysql://localhost:3306/people_test'
  process.env.FRONTEND_URL ??= 'http://localhost'
  process.env.JWT_ACCESS_SECRET ??= 'people-sync-test-only-access-secret-key'
  process.env.TOKEN_ENCRYPTION_KEY ??= 'people-sync-test-only-encryption-key-for-tests'
  peopleSync = await import('../../src/modules/ai/people-sync.js')
  peopleLinkageSync = await import('../../src/modules/ai/people-linkage-sync.js')
})

test('unavailable ignored faces do not veto an automatic merge', async () => {
  let query = ''
  const tx = {
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      query = Prisma.sql(strings, ...values).sql
      return []
    },
  } as unknown as Tx
  assert.ok(peopleSync)
  const unavailable = await peopleSync.hasUnavailableMergeReferences(tx, { userId: 'owner', profileId: faceProfileId,
    pairing: { personId: 'survivor', sourceId: 'merged' } })
  assert.equal(unavailable, false)
  assert.match(query, /a\.ignored=FALSE/)
})

test('automatic merge migrates ignored rejection rows missing from the live inventory', async () => {
  let inserted: unknown
  let deleted: unknown
  const migrationFace = (id: string) => ({ id, fileId: `file-${id}`, resultId: `result-${id}`, slot: 0,
    space: faceProfileId, personId: null, confirmed: false, rejected: ['merged'], suggestion: null,
    skipped: false, ignored: true })
  const stored = (face: ReturnType<typeof migrationFace>) => ({ ...faceData('owner', face), sampleIndex: -1,
    rejections: face.rejected.map(clusterId => ({ clusterId })) })
  const trashedId = 'trashed-ignored'
  const tx = {
    aiPeopleFace: { findMany: async () => [stored(migrationFace('live-ignored')), stored(migrationFace(trashedId))] },
    aiPeopleRejection: {
      createMany: async (args: { data: unknown; skipDuplicates: boolean }) => { inserted = args },
      deleteMany: async (args: { where: unknown }) => { deleted = args.where },
    },
  } as unknown as Tx
  assert.ok(peopleSync)
  const migrated = await peopleSync.migrateIgnoredRejectionsOutsideBook(tx, { userId: 'owner', profileId: faceProfileId,
    sourceId: 'merged', targetId: 'survivor', representedFaceIds: new Set(['live-ignored']) })
  assert.deepEqual(inserted, { data: [{ userId: 'owner', profileId: faceProfileId,
    faceId: 'trashed-ignored', clusterId: 'survivor' }], skipDuplicates: true })
  assert.deepEqual(deleted, { userId: 'owner', profileId: faceProfileId, clusterId: 'merged', faceId: { in: ['trashed-ignored'] } })
  assert.deepEqual(migrated.map(({ before, after }) => [before.id, before.rejected, after.rejected]),
    [[trashedId, ['merged'], ['survivor']]])
  const empty: Book = { people: {}, faces: {} }
  const history = peopleSync.mergeHistoryBooks({ before: empty, after: empty, dormantRejections: migrated })
  const inverse = operationEntry(history.before, { after: history.after, merge: { personId: 'survivor', sourceId: 'merged' } })
  assert.deepEqual(inverse.before.faces[trashedId]?.rejected, ['merged'])
  assert.deepEqual(inverse.after.faces[trashedId]?.rejected, ['survivor'])
  assert.deepEqual(inverse.merge?.dormantRejections, [trashedId])
})

test('automatic merge readiness excludes result IDs changed only by ignored-reference repair', () => {
  assert.ok(peopleSync)
  const active: Face = { id: 'active-face', fileId: 'file-a', resultId: 'active-result', slot: 0,
    space: faceProfileId, personId: 'merged', confirmed: false, rejected: [], suggestion: null, skipped: false }
  const ignored: Face = { id: 'ignored-face', fileId: 'file-b', resultId: 'ignored-result', slot: 0,
    space: faceProfileId, personId: null, confirmed: false, rejected: ['merged'], suggestion: null, skipped: false, ignored: true }
  const afterActive = { ...active, personId: 'survivor' }
  const afterIgnored = { ...ignored, rejected: ['survivor'] }
  const before: Book = { people: {}, faces: { [active.id]: active, [ignored.id]: ignored } }
  const after: Book = { people: {}, faces: { [active.id]: afterActive, [ignored.id]: afterIgnored } }
  assert.deepEqual(peopleSync.mergeEvidenceResultIds(before, after), ['active-result'])
})

test('readiness exempts only published ignored-only canonical results', async () => {
  let query = ''
  const tx = {
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      query = Prisma.sql(strings, ...values).sql
      return []
    },
  } as unknown as Tx
  const space = { profileId: faceProfileId, task: 'face.analysis' as const, modelId: 'face',
    modelRevision: 'v1', dimension: 2, collection: 'people-face' }
  assert.equal(await hasIncompleteIndex(tx, { userId: 'owner', profileId: faceProfileId, space }), false)
  assert.match(query, /s\.result_id IS NOT NULL AND s\.version=r\.completed_at/)
  assert.match(query, /ignored_face\.sample_index=-1 AND ignored_face\.ignored=TRUE/)
  assert.match(query, /NOT EXISTS \(SELECT 1 FROM ai_people_faces active_face/)
  assert.match(query, /active_face\.sample_index=-1 AND active_face\.ignored=FALSE/)
})

test('source availability repair includes archived profiles without queuing archived grouping', async () => {
  const queries: string[] = []
  const executeQueries: string[] = []
  const queryResults: unknown[][] = [[{ userId: 'owner', profileId: 'archived-profile' }], [{ id: 'restored-result' }]]
  let stateUpdate: unknown
  let scopeUpdate: unknown
  const tx = {
    async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      executeQueries.push(Prisma.sql(strings, ...values).sql)
      return 1
    },
    aiPeopleState: { updateMany: async (args: { data: unknown }) => { stateUpdate = args.data } },
    aiPeopleScope: { updateMany: async (args: { where: unknown; data: unknown }) => { scopeUpdate = args } },
  }
  const database = {
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      queries.push(Prisma.sql(strings, ...values).sql)
      return queryResults.shift() ?? []
    },
    async $transaction<T>(run: (client: typeof tx) => Promise<T>) { return await run(tx) },
  } as unknown as NonNullable<Parameters<typeof reconcileAvailabilityPage>[1]>

  const page = await reconcileAvailabilityPage({ userId: '', profileId: '' }, database)
  assert.equal(page.count, 1)
  assert.deepEqual(page.after, { userId: '', profileId: '' })
  assert.match(queries[0], /SELECT DISTINCT s\.user_id AS userId, s\.profile_id AS profileId/)
  assert.match(queries[0], /result_scope\.disposition IN \('available', 'archived'\)/)
  assert.ok(!queries[0].includes('retain_index'))
  assert.match(queries[1], /s\.available<>COALESCE/)
  assert.match(executeQueries[0], /UPDATE ai_people_sources/)
  assert.match(executeQueries[1], /DELETE w FROM ai_people_work/)
  assert.ok(!executeQueries.some(query => query.includes('INSERT INTO ai_people_work')))
  assert.deepEqual(stateUpdate, { revision: { increment: 1 } })
  assert.deepEqual(scopeUpdate, { where: { userId: 'owner', profileId: 'archived-profile' }, data: { workKey: null } })
})

test('linkage falls through when its locked snapshot cannot claim a future-revision job', async () => {
  assert.ok(peopleLinkageSync)
  let where: unknown
  const tx = { aiPeopleWork: { deleteMany: async (args: { where: unknown }) => { where = args.where; return { count: 0 } } } } as unknown as Tx
  const handled = await peopleLinkageSync.claimLinkageWork(tx, { userId: 'owner', profileId: faceProfileId,
    revision: 31, pending: ['future-face'] })
  assert.equal(handled, false)
  assert.ok(where !== undefined && typeof where === 'object')
  const claim = where as { userId: string; profileId: string; faceId: { in: string[] }; revision: { lte: number }; readyAt: { lte: unknown } }
  assert.equal(claim.userId, 'owner')
  assert.equal(claim.profileId, faceProfileId)
  assert.deepEqual(claim.faceId, { in: ['future-face'] })
  assert.equal(claim.revision.lte, 31)
  assert.ok(claim.readyAt.lte instanceof Date)
})
