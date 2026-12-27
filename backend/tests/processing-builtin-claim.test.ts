import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Prisma, ProcessingJob } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  AI_ENABLED: 'false',
})

test('claim scan reaches compatible work past an incompatible page and applies routing eligibility', async () => {
  const { claimCandidates } = await import('../src/modules/workers/processing.routes.js')
  const now = new Date()
  const base = {
    userId: 'owner', task: 'image.rendition', status: 'queued', priority: 2,
    params: { inputFormat: 'unsupported' }, inputBytes: 1n, targetWorkerId: null,
    executionMode: 'automatic', fallbackAt: null, createdAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
  }
  const rows = Array.from({ length: 130 }, (_, index) => ({ ...base, id: String(index).padStart(3, '0') }))
  rows[128] = { ...base, id: '128', params: { inputFormat: 'jpeg' } }
  rows[129] = { ...base, id: '129', params: { inputFormat: 'jpeg' }, executionMode: 'builtin-only' }
  const queries: Array<Record<string, unknown>> = []
  const tx = {
    processingJob: {
      findMany: async (query: { cursor?: { id: string }; take: number; where: Record<string, unknown> }) => {
        queries.push(query.where)
        const start = query.cursor ? rows.findIndex(row => row.id === query.cursor!.id) + 1 : 0
        return rows.slice(start, start + query.take)
      },
    },
  } as unknown as Prisma.TransactionClient
  const worker = {
    id: 'external', userId: 'owner', credentialHash: '', grants: ['image.rendition'],
    tasks: ['image.rendition'], heartbeatAt: now, concurrency: 1, resources: null,
    capabilities: { tasks: [{ task: 'image.rendition', inputFormats: ['jpeg'] }] },
  }
  const result: ProcessingJob[] = await claimCandidates(tx, { worker, tasks: worker.tasks, now })
  assert.deepEqual(result.map(job => job.id), ['128'])
  const tooSmall = await claimCandidates(tx, { worker, tasks: worker.tasks, now, maxInputBytes: 0n })
  assert.deepEqual(tooSmall, [])
  const boundary = await claimCandidates(tx, { worker, tasks: worker.tasks, now, maxInputBytes: 1n })
  assert.deepEqual(boundary.map(job => job.id), ['128'])
  assert.equal(queries.length, 6)
  assert.ok(JSON.stringify(queries[0]).includes('external-only'))
})

test('builtin status reads shared persisted heartbeat and reports expiry', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { processingBuiltinStatus, PROCESSING_HEARTBEAT_MS } = await import('../src/modules/workers/processing-builtin.js')
  const original = prisma.processingBuiltin.findUnique
  let heartbeatAt = new Date()
  Reflect.set(prisma.processingBuiltin, 'findUnique', async () => ({
    heartbeatAt, concurrency: 2, tasks: ['image.rendition'], resources: null, capabilities: null,
  }))
  try {
    const status = await processingBuiltinStatus()
    assert.equal(status?.online, true)
    assert.deepEqual(status?.advertisedTasks, ['image.rendition'])
    heartbeatAt = new Date(Date.now() - PROCESSING_HEARTBEAT_MS - 1)
    assert.equal((await processingBuiltinStatus())?.online, false)
  } finally {
    Reflect.set(prisma.processingBuiltin, 'findUnique', original)
  }
})
