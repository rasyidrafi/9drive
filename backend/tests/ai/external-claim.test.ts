import { expect, test } from 'bun:test'
import type { Prisma, RegisteredWorker } from '@prisma/client'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  WORKER_MODE: 'external-only', VIDEO_FACE_ANALYSIS_ENABLED: 'true',
})
const { acquireClaim } = await import('../../src/modules/ai/job-claim.js')
const worker = (extra: Record<string, unknown> = {}) => ({ id: 'worker', userId: 'owner', status: 'active',
  managedKey: null, maxConcurrency: 1, grants: [{ task: 'image.ocr', modelId: 'model', modelRevision: 'rev' }], ...extra }) as unknown as RegisteredWorker
function fixture({ active = 0, routing = '{}' } = {}) {
  let counts = 0, policies = 0
  const queries: Prisma.Sql[] = []
  const tx = {
    aiJob: { count: async () => { counts++; return active } },
    workerPolicy: { findUnique: async () => { policies++; return { routing } } },
    $queryRaw: async (query: Prisma.Sql) => { queries.push(query); return [] },
  } as unknown as Prisma.TransactionClient
  return { tx, queries, counts: () => counts, policies: () => policies }
}
const now = new Date()
const signal = () => new AbortController().signal

test('managed or inactive workers cannot claim even with a valid grant', async () => {
  const store = fixture()
  for (const invalid of [worker({ managedKey: 'cloud' }), worker({ managedKey: 'local:image.ocr' }), worker({ status: 'paused' })])
    expect(await acquireClaim(store.tx, { worker: invalid, now, signal: signal() })).toBeNull()
  expect(store.counts()).toBe(0)
  expect(store.queries).toHaveLength(0)
})

test('concurrency cap and caller cancellation prevent candidate searches', async () => {
  const full = fixture({ active: 1 })
  expect(await acquireClaim(full.tx, { worker: worker(), now, signal: signal() })).toBeNull()
  expect(full.policies()).toBe(0)
  const aborted = fixture()
  const controller = new AbortController(); controller.abort()
  expect(await acquireClaim(aborted.tx, { worker: worker(), now, signal: controller.signal })).toBeNull()
  expect(aborted.queries).toHaveLength(0)
})

test('specific routing gates task candidates without builtin preference or cloud reservation', async () => {
  const routing = JSON.stringify({ 'image.ocr': { mode: 'specific', workerId: 'other-worker' } })
  const store = fixture({ routing })
  expect(await acquireClaim(store.tx, { worker: worker(), now, signal: signal() })).toBeNull()
  expect(store.queries).toHaveLength(1)
  const query = store.queries[0]!
  expect(query.sql).toContain('AND j.task IN')
  expect(query.values.filter(value => value === 'image.ocr')).toHaveLength(1)
  expect(query.sql).not.toContain('managed_key')
  expect(query.sql).toContain('video_face_consent = TRUE')
  expect(query.sql).toContain('automatic_revoked = FALSE')
  expect(query.sql).toContain('ai_owner_profiles')
})


test('transaction rechecks live external identity, admin ownership and session after locking', async () => {
  const { prisma } = await import('../../src/config/prisma.js')
  const { inWorkerTransaction } = await import('../../src/modules/ai/job-transaction.js')
  const original = prisma.$transaction
  const future = new Date(Date.now() + 60_000)
  let current = worker({ sessionHash: 'session', sessionExpiresAt: future, compressionGrants: null, processingGrants: null })
  let owner = { status: 'active', role: 'admin' }
  const tx = {
    $queryRaw: async (parts: TemplateStringsArray) => {
      const sql = parts.join('?')
      if (sql.includes('FROM workers')) return [{ id: 'worker' }]
      if (sql.includes('FROM users')) return [owner]
      if (sql.includes('UTC_TIMESTAMP')) return [{ ts: new Date() }]
      throw new Error('unexpected query')
    },
    registeredWorker: { findUniqueOrThrow: async () => current },
  }
  Reflect.set(prisma, '$transaction', async (callback: (value: unknown) => Promise<unknown>) => await callback(tx))
  const authenticated = worker({ sessionHash: 'session' })
  try {
    expect(await inWorkerTransaction(authenticated, async () => 'claimed')).toBe('claimed')
    for (const override of [{ managedKey: 'cloud' }, { managedKey: 'local:image.ocr' }, { status: 'paused' },
      { sessionHash: 'replaced' }, { sessionExpiresAt: new Date(0) }, { compressionGrants: ['image.compress'] }]) {
      current = worker({ sessionHash: 'session', sessionExpiresAt: future, compressionGrants: null, processingGrants: null, ...override })
      await expect(inWorkerTransaction(authenticated, async () => 'claimed')).rejects.toMatchObject({ code: 'WORKER_AUTH_INVALID' })
    }
    current = worker({ sessionHash: 'session', sessionExpiresAt: future, compressionGrants: null, processingGrants: null })
    owner = { status: 'active', role: 'user' }
    await expect(inWorkerTransaction(authenticated, async () => 'claimed')).rejects.toMatchObject({ code: 'WORKER_AUTH_INVALID' })
  } finally { Reflect.set(prisma, '$transaction', original) }
})
