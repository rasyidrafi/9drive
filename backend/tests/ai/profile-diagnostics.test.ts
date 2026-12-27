import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'
import { faceGrant, faceProfileId } from './face-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), WORKER_MODE: 'hybrid',
})

const key = { userId: 'owner-fixture', profileId: faceProfileId }
const profile = {
  ...faceGrant, id: faceProfileId, label: 'Face fixture', dimension: 512, video: true,
  peoplePolicy: 'edgeface-s-heuristic-v1', approved: true, disposition: 'available', scopeEpoch: 1,
  retainIndex: true, results: 5, queued: 5, indexed: 1, clusters: 2,
} as const

function databaseFixture() {
  const info = { routing: 'builtin-only', consent: true, observationReads: 0 }
  const worker = {
    status: 'active', grants: [faceGrant], managedKey: null, maxConcurrency: 1,
    lastSeenAt: new Date(), sessionExpiresAt: new Date(Date.now() + 15_000),
  }
  const db = {
    registeredWorker: { findMany: async ({ where }: { where: { userId: string; status: unknown } }) => {
      assert.equal(where.userId, key.userId)
      assert.deepEqual(where.status, { in: ['active', 'paused'] })
      return [
        { ...worker, id: 'external-live' },
        { ...worker, id: 'builtin-live', managedKey: `local:${faceProfileId}`, lastSeenAt: null },
        { ...worker, id: 'paused', status: 'paused' },
        { ...worker, id: 'expired', sessionExpiresAt: new Date(0) },
        { ...worker, id: 'wrong-revision', grants: [{ ...faceGrant, modelRevision: 'other' }] },
      ]
    } },
    workerPolicy: { findUnique: async ({ where }: { where: { userId: string } }) => {
      assert.equal(where.userId, key.userId)
      return { routing: JSON.stringify({ 'face.analysis': { mode: info.routing } }) }
    } },
    aiJob: { groupBy: async ({ where }: { where: { userId: string; profileId: string } }) => {
      assert.equal(where.userId, key.userId)
      assert.equal(where.profileId, key.profileId)
      return [['queued', 3], ['leased', 2], ['failed', 1]].map(([status, count]) => ({ status, _count: { _all: count } }))
    } },
    aiPeopleScope: { findFirst: async ({ where }: { where: object }) => {
      assert.deepEqual(where, { ...key, owner: { enabled: true, user: { aiVectorPolicy: { face: true } } } })
      return info.consent ? { enabled: true } : null
    } },
    $queryRaw: async (parts: TemplateStringsArray, ...parameters: unknown[]) => {
      const sql = parts.join('?')
      if (sql.includes('AS activeFiles')) {
        assert.match(sql, /COUNT\(DISTINCT r\.file_id\)/)
        assert.match(sql, /r\.user_id = \? AND r\.profile_id = \?/)
        assert.deepEqual(parameters.slice(0, 2), [key.userId, key.profileId])
        return [{ activeFiles: 2n, activeResults: 3n }]
      }
      if (sql.includes('WITH wanted AS')) {
        const predicates = parameters.filter((param): param is Prisma.Sql => typeof param === 'object' && param !== null && 'values' in param)
        assert.equal(predicates.filter(predicate => predicate.values.includes(key.profileId)).length, 2, 'wanted and cleanup are profile-scoped')
        return [
          { state: 'pending', results: 3n, points: 0n, lastSyncAt: null },
          { state: 'failed', results: 1n, points: 0n, lastSyncAt: null },
          { state: 'cleanup', results: 2n, points: 0n, lastSyncAt: null },
        ]
      }
      assert.match(sql, /COUNT\(DISTINCT i\.id\)/)
      assert.match(sql, /ps.enabled = TRUE/)
      assert.match(sql, /vp.face = TRUE/)
      info.observationReads++
      return [{ faces: 4n, identities: 2n }]
    },
    $executeRaw: () => assert.fail('Profile diagnostics must not write'),
  }
  return { db: db as unknown as Prisma.TransactionClient, info }
}

test('profile diagnostics separate worker, job, live result, index and People status', async () => {
  const { profileDiagnostics } = await import('../../src/modules/ai/profile-management-diagnostics.js')
  const { db } = databaseFixture()
  assert.deepEqual(await profileDiagnostics(db, { key, status: profile, peopleConfigured: true }), {
    registered: 4, online: 2, routable: 1, blockedReason: null,
    queued: 3, leased: 2, failed: 1, activeFiles: 2, activeResults: 3,
    pendingIndex: 3, failedIndex: 1, cleanup: 2, faces: 4, identities: 2, peopleEnabled: true,
  })
})

test('routing rules, archive and revoked consent affect only the applicable diagnostics', async () => {
  const { profileDiagnostics } = await import('../../src/modules/ai/profile-management-diagnostics.js')
  const { db, info } = databaseFixture()
  process.env.WORKER_MODE = 'external-only'
  onTestFinished(() => { process.env.WORKER_MODE = 'hybrid' })
  info.consent = false
  const parameters = { key, status: profile, peopleConfigured: true }
  const blocked = await profileDiagnostics(db, parameters)
  assert.equal(blocked.routable, 0)
  assert.equal(blocked.blockedReason, 'routing_blocked')
  assert.equal(blocked.activeResults, 3)
  assert.equal(blocked.cleanup, 2)
  assert.equal(blocked.faces, 0)
  assert.equal(blocked.identities, 0)
  assert.equal(blocked.peopleEnabled, false)
  assert.equal(info.observationReads, 0)

  info.consent = true
  const archived = await profileDiagnostics(db, { ...parameters, status: { ...profile, disposition: 'archived', retainIndex: false } })
  assert.equal(archived.blockedReason, 'profile_archived')
  assert.equal(archived.peopleEnabled, false)
  assert.equal(archived.faces, 4)
  assert.equal(archived.identities, 2)
})
