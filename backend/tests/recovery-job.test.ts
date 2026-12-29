import { describe, expect, test } from 'bun:test'
import type { File, MediaRecoveryJob, Prisma } from '@prisma/client'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/recovery_job_test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { claimRecoveryJob, finishRecoveryJob, eligibleRecoverySource, enqueueRecoveryInTransaction, heartbeatRecoveryJob, RECOVERY_MAX_BYTES, sourceVerifiedInTransaction } = await import('../src/modules/recovery/job.js')
const { sourceVersion } = await import('../src/modules/media/version.js')

const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'object',
  checksum: null, mimeType: 'application/octet-stream', status: 'active', deletedAt: null,
  sizeBytes: 1n, contentSha256: 'a'.repeat(64), pendingSha256: null } as File

describe('recovery registration', () => {
  test('direct claims can restrict owner, provider and input capacity before scanning', async () => {
    const find = prisma.mediaRecoveryJob.findMany
    let query: unknown
    try {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', async (args: unknown) => { query = args; return [] })
      expect(await claimRecoveryJob(60_000, { ownerId: 'owner', s3Only: true, maxInputBytes: 123n })).toBeNull()
      const where = (query as { where: { userId: string; sourceBytes: { lte: bigint }; file: { provider: string } } }).where
      expect(where.userId).toBe('owner')
      expect(where.sourceBytes.lte).toBe(123n)
      expect(where.file.provider).toBe('s3')
      await expect(claimRecoveryJob(60_000, { maxInputBytes: 0n })).rejects.toThrow()
      await expect(claimRecoveryJob(60_000, { maxInputBytes: RECOVERY_MAX_BYTES + 1n })).rejects.toThrow()
    } finally { Reflect.set(prisma.mediaRecoveryJob, 'findMany', find) }
  })

  test('accepts visual and unclassified S3 uploads up to 10 GiB', () => {
    expect(eligibleRecoverySource({ ...file, provider: 'google' })).toBe(false)
    expect(eligibleRecoverySource({ ...file, mimeType: 'application/pdf' })).toBe(false)
    expect(eligibleRecoverySource({ ...file, mimeType: 'audio/mp4' })).toBe(false)
    expect(eligibleRecoverySource({ ...file, mimeType: 'image/jpeg' })).toBe(true)
    expect(eligibleRecoverySource({ ...file, mimeType: 'video/webm' })).toBe(true)
    expect(eligibleRecoverySource({ ...file, sizeBytes: RECOVERY_MAX_BYTES })).toBe(true)
    expect(eligibleRecoverySource({ ...file, sizeBytes: RECOVERY_MAX_BYTES + 1n })).toBe(false)
    expect(eligibleRecoverySource({ ...file, sizeBytes: 0n })).toBe(false)
    expect(eligibleRecoverySource({ ...file, status: 'deleted' })).toBe(false)
    expect(eligibleRecoverySource({ ...file, deletedAt: new Date() })).toBe(false)
  })

  test('feature gate, committed digest and pending claims control claimability', async () => {
    const creates: Array<{ data: Array<{ status: string; sourceSha256: string | null }> }> = []
    const updates: unknown[] = []
    const tx = { mediaRecoveryJob: { createMany: async (args: typeof creates[number]) => { creates.push(args) },
      updateMany: async (args: unknown) => { updates.push(args) } } } as unknown as Prisma.TransactionClient
    await enqueueRecoveryInTransaction(tx, { file, enabled: false })
    expect(creates.length).toBe(0)
    await enqueueRecoveryInTransaction(tx, { file: { ...file, pendingSha256: 'b'.repeat(64) }, enabled: true })
    expect(creates[0]?.data[0]?.status).toBe('WAITING_SOURCE')
    expect(updates.length).toBe(0)
    await sourceVerifiedInTransaction(tx, { file, enabled: true })
    expect(creates[1]?.data[0]?.status).toBe('QUEUED')
    expect(creates[1]?.data[0]?.sourceSha256).toBe(file.contentSha256)
    expect(updates.length).toBe(1)
    await enqueueRecoveryInTransaction(tx, { file: { ...file, contentSha256: 'invalid' }, enabled: true })
    expect(creates[2]?.data[0]?.status).toBe('WAITING_SOURCE')
  })

  test('claim filters unavailable owners and accounts and heartbeat fences the source and lease', async () => {
    const find = prisma.mediaRecoveryJob.findMany
    const update = prisma.mediaRecoveryJob.updateMany
    const queries: unknown[] = []
    try {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', async (args: unknown) => { queries.push(args); return [] })
      expect(await claimRecoveryJob(3000)).toBeNull()
      const query = JSON.stringify(queries[0])
      expect(query).toContain('connectedAccount')
      expect(query).toContain('connected')
      expect(query).toContain('active')
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async (args: unknown) => { queries.push(args); return { count: 1 } })
      const claim = { file, token: 'secret-token', job: { id: 'job', userId: file.userId, fileId: file.id,
        sourceVersion: 'version' } as MediaRecoveryJob }
      expect(await heartbeatRecoveryJob(claim, { leaseMs: 3000 })).toBe(true)
      const heartbeat = JSON.stringify(queries[1], (_, value) => typeof value === 'bigint' ? value.toString() : value)
      expect(heartbeat).toContain('leaseToken')
      expect(heartbeat).not.toContain('secret-token')
      expect(heartbeat).toContain('leaseExpiresAt')
      expect(heartbeat).toContain('connectedAccount')
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async () => ({ count: 0 }))
      expect(await heartbeatRecoveryJob(claim, { leaseMs: 3000 })).toBe(false)
      await expect(heartbeatRecoveryJob(claim, { leaseMs: 0 })).rejects.toThrow()
    } finally {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', find)
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', update)
    }
  })
  test('capacity deferral preserves attempts and partial publication requires evidence', async () => {
    const original = prisma.mediaRecoveryJob.updateMany
    const transaction = prisma.$transaction
    const updates: Array<{ data: { status: string; attempt?: { decrement: number } } }> = []
    const order: string[] = []
    const claim = { file, token: 'token', job: { id: 'job', userId: file.userId, fileId: file.id,
      sourceVersion: 'version', attempt: 5 } as MediaRecoveryJob }
    try {
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async (args: typeof updates[number]) => { order.push('update'); updates.push(args); return { count: 1 } })
      Reflect.set(prisma, '$transaction', async (callback: (tx: unknown) => Promise<unknown>) => await callback({
        $queryRaw: async () => { order.push('file lock') }, mediaRecoveryJob: prisma.mediaRecoveryJob,
      }))
      expect(await finishRecoveryJob(claim, { kind: 'capacity', reasonCode: 'CAPACITY', delayMs: 1000 })).toBe(true)
      expect(order).toEqual(['file lock', 'update'])
      expect(updates[0]?.data.status).toBe('RETRY_WAIT')
      expect(updates[0]?.data.attempt?.decrement).toBe(1)
      order.length = 0
      expect(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NOT_MEDIA', authorize: async (_tx, ownerId) => {
        order.push(`authorize ${ownerId}`)
        return false
      } })).toBe(false)
      expect(order).toEqual(['authorize owner'])
      expect(updates.length).toBe(1)
      expect(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NORMAL', authorize: async () => {
        order.push('authorized')
        return true
      } })).toBe(true)
      expect(order).toEqual(['authorize owner', 'authorized', 'file lock', 'update'])
      await expect(finishRecoveryJob(claim, { kind: 'terminal', outcome: 'PARTIAL', outputMime: 'image/gif' })).rejects.toThrow()
      expect(updates.length).toBe(2)
    } finally {
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', original)
      Reflect.set(prisma, '$transaction', transaction)
    }
  })

  test('heartbeat stops when remote authorization is revoked', async () => {
    const transaction = prisma.$transaction
    let updates = 0
    const claim = { file, token: 'token', job: { id: 'job', userId: file.userId, fileId: file.id,
      sourceVersion: 'version' } as MediaRecoveryJob }
    try {
      Reflect.set(prisma, '$transaction', async (callback: (tx: unknown) => Promise<unknown>) => await callback({
        mediaRecoveryJob: { updateMany: async () => { updates++; return { count: 1 } } },
      }))
      expect(await heartbeatRecoveryJob(claim, { leaseMs: 3000, authorize: async (_tx, ownerId) => ownerId !== 'owner' })).toBe(false)
      expect(updates).toBe(0)
      expect(await heartbeatRecoveryJob(claim, { leaseMs: 3000, authorize: async () => true })).toBe(true)
      expect(updates).toBe(1)
    } finally { Reflect.set(prisma, '$transaction', transaction) }
  })

  test('claim does not mutate a candidate after remote authorization is revoked', async () => {
    const find = prisma.mediaRecoveryJob.findMany
    const transaction = prisma.$transaction
    let updates = 0
    const candidate = { id: 'job', userId: file.userId, sourceVersion: sourceVersion(file), sourceBytes: file.sizeBytes,
      sourceSha256: file.contentSha256, attempt: 0, file: { ...file, connectedAccount: { userId: file.userId, provider: file.provider } } }
    try {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', async () => [candidate])
      Reflect.set(prisma, '$transaction', async (callback: (tx: unknown) => Promise<unknown>) => await callback({
        mediaRecoveryJob: { updateMany: async () => { updates++; return { count: 1 } } },
      }))
      expect(await claimRecoveryJob(3000, { ownerId: 'owner', authorize: async () => false })).toBeNull()
      expect(updates).toBe(0)
    } finally {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', find)
      Reflect.set(prisma, '$transaction', transaction)
    }
  })

})
