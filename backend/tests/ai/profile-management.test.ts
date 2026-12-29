import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { faceProfileId } from './face-fixture.js'
import { catalogFixture } from './profile-management-catalog-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const key = { userId: 'owner-a', profileId: faceProfileId }

test('erase confirmation is scoped to the owner, profile and expiry', () => {
  const { issueEraseToken, readEraseToken } = require('../../src/modules/ai/profile-management-token.js') as typeof import('../../src/modules/ai/profile-management-token.js')
  const now = 1_000_000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  const claims = { scopeEpoch: 3, snapshot: 'b'.repeat(64) }
  const token = issueEraseToken(key, claims)
  assert.deepEqual(readEraseToken(key, token), { ...claims, expiresAt: now + 300_000 })
  assert.throws(() => readEraseToken({ ...key, userId: 'owner-b' }, token), { code: 'AI_PROFILE_ERASE_PREVIEW_REQUIRED' })
  assert.throws(() => readEraseToken({ ...key, profileId: 'c'.repeat(64) }, token), { code: 'AI_PROFILE_ERASE_PREVIEW_REQUIRED' })
  assert.throws(() => readEraseToken(key, `${token}.extra`), { code: 'AI_PROFILE_ERASE_PREVIEW_REQUIRED' })
  clock.mockImplementation(() => now + 300_000)
  assert.throws(() => readEraseToken(key, token), { code: 'AI_PROFILE_ERASE_PREVIEW_REQUIRED' })
})

function fixture() {
  const changes: string[] = []
  const state = { scopeEpoch: 4, disposition: 'available', retainIndex: 1 }
  const data = {
    isDefault: true, activeJobs: 2, workDigest: 'backlog-a', results: 2, clusters: 1, revision: 7,
    tombstones: 0, hasCheckpoint: true, canReadClusters: true,
  }
  const tx = {
    $queryRaw: async (parts: TemplateStringsArray) => {
      const sql = parts.join('?')
      if (sql.includes('FROM users')) return [{ id: key.userId }]
      if (sql.includes('FROM ai_automation_policies')) return [{ policyVersion: 4 }]
      if (sql.includes('FROM ai_people_states')) return [{ revision: data.revision }]
      if (sql.includes('FROM ai_owner_profiles')) return [{ ...state }]
      if (sql.includes('FROM ai_jobs')) return data.activeJobs ? [
        { status: 'leased', total: 1n, workDigest: 'leased-job' },
        { status: 'queued', total: 1n, workDigest: data.workDigest },
      ] : []
      throw new Error('Unexpected lock query')
    },
    $executeRaw: async (parts: TemplateStringsArray, ...args: unknown[]) => {
      const sql = parts.join('?')
      if (sql.includes('DELETE c FROM ai_canonical_previews')) {
        assert.equal(args[0], key.userId)
        assert.deepEqual(args.slice(2), [key.profileId, key.profileId])
        assert.match(sql, /JSON_CONTAINS/)
        changes.push('scoped SQL')
        return
      }
      assert.deepEqual(args, [key.userId, key.profileId])
      if (sql.includes('UPDATE ai_owner_profiles')) {
        assert.match(sql, /NOT EXISTS .*ai_vector_entries/)
        changes.push('finish erase')
        if (!data.hasCheckpoint) state.disposition = 'archived'
        return
      }
      changes.push(sql.includes('people_identities') ? 'covers' : 'scoped SQL')
    },
    aiAutomationGrant: {
      findFirst: async () => data.isDefault ? { id: 'default' } : null,
      deleteMany: async ({ where }: { where: object }) => {
        assert.deepEqual(where, { ...key, effectiveUntil: { not: null } })
        changes.push('windows')
      },
    },
    aiOwnerProfile: { updateMany: async ({ where, data: update }: {
      where: typeof key & { scopeEpoch: number }; data: { disposition: string; retainIndex: boolean }
    }) => {
      assert.deepEqual(where, { ...key, scopeEpoch: state.scopeEpoch })
      state.scopeEpoch++
      state.disposition = update.disposition
      state.retainIndex = Number(update.retainIndex)
      changes.push('scope')
      return { count: 1 }
    } },
    aiJob: {
      count: async () => data.activeJobs,
      updateMany: async ({ where, data: update }: { where: object; data: { status: string; leaseHash: string | null } }) => {
        assert.deepEqual(where, key)
        assert.equal(update.status, 'deleted')
        assert.equal(update.leaseHash, null)
        data.tombstones++
        data.activeJobs = 0
        changes.push('jobs')
      },
    },
    aiResult: {
      count: async () => data.results, findFirst: async () => data.results ? { id: 'most-recent-result' } : null,
      deleteMany: async ({ where }: { where: object }) => {
        assert.deepEqual(where, key)
        data.results = 0
        changes.push('results')
      },
    },
    aiCluster: { count: async ({ where }: { where: { scope?: unknown } }) => {
      if (!where.scope) return data.clusters
      assert.deepEqual(where.scope, { owner: { enabled: true, user: { aiVectorPolicy: { face: true } } } })
      return data.canReadClusters ? data.clusters : 0
    } },
    aiPeopleSource: { deleteMany: async ({ where }: { where: object }) => {
      assert.deepEqual(where, key)
      changes.push('sources')
    } },
    aiPeopleScope: { deleteMany: async ({ where }: { where: object }) => {
      assert.deepEqual(where, key)
      data.clusters = 0
      changes.push('people scope')
    } },
    aiPeopleState: { updateMany: async () => { data.revision++ } },
  }
  return { changes, state, data, tx }
}

function stub(target: object, key: string, replacement: unknown) {
  const original: unknown = Reflect.get(target, key)
  Reflect.set(target, key, replacement)
  onTestFinished(() => { Reflect.set(target, key, original) })
}

type ReadScope = { scopeEpoch: number; disposition: string; retainIndex: boolean }

async function setupCatalog(writeTx: object = {}) {
  const { prisma } = await import('../../src/config/prisma.js')
  const { syncProfiles } = await import('../../src/modules/ai/profiles.js')
  const db = { ...catalogFixture(), ...writeTx }
  stub(prisma, '$transaction', async (run: (tx: typeof db) => Promise<unknown>) => run(db))
  await syncProfiles()
  return prisma
}

function stubReads(prisma: typeof import('../../src/config/prisma.js').prisma, getScope: () => ReadScope) {
  stub(prisma, '$executeRaw', async () => assert.fail('Read attempted a database write'))
  stub(prisma, '$queryRaw', async () => [])
  stub(prisma.aiOwnerProfile, 'findMany', async () => [{ profileId: key.profileId, ...getScope() }])
  stub(prisma.aiResult, 'groupBy', async () => [])
  stub(prisma.aiJob, 'groupBy', async () => [])
  stub(prisma.aiCluster, 'groupBy', async ({ where }: { where: { profileId?: string } }) => {
    assert.deepEqual(where, {
      userId: key.userId, ...(where.profileId ? { profileId: key.profileId } : {}),
      scope: { owner: { enabled: true, user: { aiVectorPolicy: { face: true } } } },
    })
    return []
  })
}

test('profile lifecycle rejects active defaults and stale confirms, tombstones jobs and preserves index cleanup', async () => {
  const { tx, changes, state, data } = fixture()
  const prisma = await setupCatalog(tx)
  stubReads(prisma, () => ({ ...state, retainIndex: Boolean(state.retainIndex) }))
  const lifecycle = await import('../../src/modules/ai/profile-management-lifecycle.js')

  const { previewProfileErase, updateOwnerProfile, eraseOwnerProfile } = lifecycle
  await assert.rejects(previewProfileErase(key), { code: 'AI_PROFILE_IS_DEFAULT' })
  data.isDefault = false
  await assert.rejects(updateOwnerProfile(key, { scopeEpoch: 3, disposition: 'archived', retainIndex: true }), { code: 'AI_PROFILE_CHANGED' })
  await assert.rejects(updateOwnerProfile(key, { scopeEpoch: 4, disposition: 'archived', retainIndex: true }), { code: 'AI_PROFILE_HAS_BACKLOG' })
  const old = await previewProfileErase(key)
  assert.equal(old.results, 2)
  assert.equal(old.clusters, 1)
  assert.equal(old.queued, 1)
  assert.equal(old.leased, 1)
  data.revision++
  await assert.rejects(eraseOwnerProfile(key, old.token), { code: 'AI_PROFILE_CHANGED' })
  assert.deepEqual(changes, [])

  const replacedWork = await previewProfileErase(key)
  data.workDigest = 'backlog-b'
  await assert.rejects(eraseOwnerProfile(key, replacedWork.token), { code: 'AI_PROFILE_CHANGED' })
  assert.deepEqual(changes, [], 'a new job cannot be erased by an older confirmation with the same displayed counts')

  data.canReadClusters = false
  const fresh = await previewProfileErase(key)
  assert.equal(fresh.clusters, 0, 'revoked People/indexing consent hides cluster impact')
  await eraseOwnerProfile(key, fresh.token)
  assert.equal(state.disposition, 'erasing')
  assert.equal(state.retainIndex, 0)
  assert.deepEqual(changes, ['scope', 'windows', 'scoped SQL', 'jobs', 'covers', 'scoped SQL', 'sources', 'people scope', 'results', 'finish erase'])
  await eraseOwnerProfile(key, fresh.token)
  state.disposition = 'archived' // Indexer removed the durable entries and status finalized the marker.
  await eraseOwnerProfile(key, fresh.token)
  assert.equal(data.tombstones, 1)

  data.results = 2
  data.clusters = 1
  await updateOwnerProfile(key, { scopeEpoch: 5, disposition: 'available', retainIndex: true })
  await updateOwnerProfile(key, { scopeEpoch: 6, disposition: 'archived', retainIndex: true })
  assert.deepEqual(changes.slice(-3), ['scope', 'windows', 'scope'])
  assert.equal(data.results, 2, 'archive does not erase results')
  assert.equal(data.clusters, 1, 'archive does not erase curation')
  assert.equal(data.tombstones, 1, 'availability changes do not resurrect or erase jobs')

  data.hasCheckpoint = false
  const noCheckpoint = await previewProfileErase(key)
  await eraseOwnerProfile(key, noCheckpoint.token)
  assert.equal(state.disposition, 'archived', 'DB-only erase finalizes in the purge transaction')
})

test('profile reads use approved metadata, filter cluster counts, and never finalize erases', async () => {
  const prisma = await setupCatalog()
  const { getProfile } = await import('../../src/modules/ai/profiles.js')
  const { ownerProfileStatus, listOwnerProfiles } = await import('../../src/modules/ai/profile-management.js')
  stubReads(prisma, () => ({ disposition: 'erasing', scopeEpoch: 2, retainIndex: false }))
  const status = await ownerProfileStatus(key)
  assert.equal(status.label, getProfile(key.profileId)?.label)
  assert.notEqual(status.label, 'Stored fixture label')
  assert.equal(status.disposition, 'erasing')
  assert.equal(status.clusters, 0)
  const listed = (await listOwnerProfiles(key.userId)).profiles.find(profile => profile.id === key.profileId)
  assert.deepEqual(listed, status)
})

afterEach(() => { mock.restore() })
