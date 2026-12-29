import { expect, test } from 'bun:test'
import type { File, MediaRecoveryJob } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/recovery_profile_test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { claimRecoveryJob, finishRecoveryJob, RECOVERY_POLICY_VERSION } = await import('../src/modules/recovery/job.js')

test('profile deferrals release the lease without consuming an attempt and fence source and policy', async () => {
  const original = prisma.mediaRecoveryJob.updateMany
  const transaction = prisma.$transaction
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = []
  try {
    Reflect.set(prisma.mediaRecoveryJob, 'updateMany', async (args: typeof updates[number]) => { updates.push(args); return { count: 1 } })
    Reflect.set(prisma, '$transaction', async (callback: (tx: unknown) => Promise<unknown>) => await callback({
      $queryRaw: async () => [], mediaRecoveryJob: prisma.mediaRecoveryJob,
    }))
    const claim = { token: 'secret', file: { id: 'file', userId: 'user' } as File,
      job: { id: 'job', userId: 'user', fileId: 'file', sourceVersion: 'v1', sourceSha256: 'digest', policyVersion: 1, attempt: 1 } as MediaRecoveryJob }
    for (const reasonCode of ['RECOVERY_PROFILE_DISABLED', 'RECOVERY_PARTIAL_GIF_DISABLED'] as const) {
      expect(await finishRecoveryJob(claim, { kind: 'profile', detectedFormat: 'gif', detectedKind: 'image', reasonCode })).toBe(true)
    }
    for (const [index, update] of updates.entries()) {
      expect(update.data).toMatchObject({ status: 'PROFILE_DEFERRED', detectedFormat: 'gif', attempt: { decrement: 1 }, leaseToken: null, leaseExpiresAt: null,
        reasonCode: index === 0 ? 'RECOVERY_PROFILE_DISABLED' : 'RECOVERY_PARTIAL_GIF_DISABLED' })
      expect(update.where).toMatchObject({ status: 'LEASED', policyVersion: 1, sourceVersion: 'v1', sourceSha256: 'digest' })
    }
  } finally { Reflect.set(prisma.mediaRecoveryJob, 'updateMany', original); Reflect.set(prisma, '$transaction', transaction) }
})

test('repeated claims only select deferred jobs for their enabled format and partial policy', async () => {
  const original = prisma.mediaRecoveryJob.findMany
  const queries: Array<{ where: { policyVersion: number; OR: Array<Record<string, unknown>> } }> = []
  try {
    Reflect.set(prisma.mediaRecoveryJob, 'findMany', async (args: typeof queries[number]) => { queries.push(args); return [] })
    const disabled = { profiles: new Set<string>(), partialGif: false }
    await claimRecoveryJob(3000, { policy: disabled })
    await claimRecoveryJob(3000, { policy: disabled })
    await claimRecoveryJob(3000, { policy: { profiles: new Set(['jpeg']), partialGif: true } })
    await claimRecoveryJob(3000, { policy: { profiles: new Set(['gif']), partialGif: false } })
    await claimRecoveryJob(3000, { policy: { profiles: new Set(['gif']), partialGif: true } })
    for (const query of queries) expect(query.where.policyVersion).toBe(RECOVERY_POLICY_VERSION)
    expect(queries[0]?.where.OR.slice(2)).toEqual(queries[1]?.where.OR.slice(2))
    expect(queries[2]?.where.OR).toContainEqual({ status: 'PROFILE_DEFERRED', reasonCode: 'RECOVERY_PROFILE_DISABLED', detectedFormat: { in: ['jpeg'] } })
    expect(JSON.stringify(queries[2]?.where.OR)).not.toContain('RECOVERY_PARTIAL_GIF_DISABLED')
    expect(JSON.stringify(queries[3]?.where.OR)).not.toContain('RECOVERY_PARTIAL_GIF_DISABLED')
    expect(queries[4]?.where.OR).toContainEqual({ status: 'PROFILE_DEFERRED', reasonCode: 'RECOVERY_PARTIAL_GIF_DISABLED', detectedFormat: 'gif' })
  } finally { Reflect.set(prisma.mediaRecoveryJob, 'findMany', original) }
})
