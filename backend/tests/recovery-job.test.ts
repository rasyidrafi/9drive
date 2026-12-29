import { describe, expect, test } from 'bun:test'
import type { File, MediaRecoveryJob, Prisma } from '@prisma/client'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/recovery_job_test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { claimRecoveryJob, finishRecoveryJob, eligibleRecoverySource, enqueueRecoveryInTransaction, heartbeatRecoveryJob, RECOVERY_MAX_BYTES, sourceVerifiedInTransaction } = await import('../src/modules/recovery/job.js')

const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'object',
  checksum: null, mimeType: 'application/octet-stream', status: 'active', deletedAt: null,
  sizeBytes: 1n, contentSha256: 'a'.repeat(64), pendingSha256: null } as File

describe('recovery registration', () => {
  test('accepts every MIME and the inclusive 10 GiB boundary only for active files', () => {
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
      expect(await heartbeatRecoveryJob(claim, 3000)).toBe(true)
      const heartbeat = JSON.stringify(queries[1], (_, value) => typeof value === 'bigint' ? value.toString() : value)
      expect(heartbeat).toContain('leaseToken')
      expect(heartbeat).not.toContain('secret-token')
      expect(heartbeat).toContain('leaseExpiresAt')
      expect(heartbeat).toContain('connectedAccount')
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async () => ({ count: 0 }))
      expect(await heartbeatRecoveryJob(claim, 3000)).toBe(false)
      await expect(heartbeatRecoveryJob(claim, 0)).rejects.toThrow()
    } finally {
      Reflect.set(prisma.mediaRecoveryJob, 'findMany', find)
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', update)
    }
  })
  test('capacity deferral preserves attempts and partial publication requires evidence', async () => {
    const original = prisma.mediaRecoveryJob.updateMany
    const updates: Array<{ data: { status: string; attempt?: { decrement: number } } }> = []
    const claim = { file, token: 'token', job: { id: 'job', userId: file.userId, fileId: file.id,
      sourceVersion: 'version', attempt: 5 } as MediaRecoveryJob }
    try {
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async (args: typeof updates[number]) => { updates.push(args); return { count: 1 } })
      expect(await finishRecoveryJob(claim, { kind: 'capacity', reasonCode: 'CAPACITY', delayMs: 1000 })).toBe(true)
      expect(updates[0]?.data.status).toBe('RETRY_WAIT')
      expect(updates[0]?.data.attempt?.decrement).toBe(1)
      await expect(finishRecoveryJob(claim, { kind: 'terminal', outcome: 'PARTIAL', outputMime: 'image/gif' })).rejects.toThrow()
      expect(updates.length).toBe(1)
    } finally {
      Reflect.set(prisma.mediaRecoveryJob, 'updateMany', original)
    }
  })

})
