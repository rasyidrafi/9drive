import { randomBytes } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { acquireHostSlot, type HostSlotRelease } from '../workers/host-budget.js'
import { retryDelay, tokenHash, workerTransaction } from '../workers/runtime.js'
import type { Job } from './provider.js'
import { resetAttempt } from './attempt.js'
import { validateAndStage } from './transfer.js'

// WHY: A trusted worker leases each parked output independently of the encoder.
const LEASE_TOKEN_BYTES = 32
const VALIDATION_LEASE_MS = 120_000
const VALIDATION_RENEW_MS = 30_000
const MAX_VALIDATION_ATTEMPTS = 3
const VALIDATION_BATCH = 8
const VALIDATION_DRAIN_BUDGET_MS = 30_000
const VALIDATION_FAILED = 'VALIDATION_FAILED'
const VALIDATION_CANCELLED = 'VALIDATION_CANCELLED'
const VALIDATION_TASK_PREFIX = 'validation.'

type ClaimedValidation = { job: Job & { file: { user: { status: string } } }; lease: string }

type ValidationRun = { signal: AbortSignal; validate: typeof validateAndStage }

function validationWhere(job: Job, lease: string): Prisma.CompressionJobWhereInput {
  return { id: job.id, status: 'validating', validationLeaseHash: tokenHash(lease),
    validationLeaseExpiresAt: { gt: new Date() } }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref()
    signal.addEventListener('abort', done, { once: true })
  })
}

async function detach(tx: Prisma.TransactionClient, job: Job) {
  if (job.objectId === null || job.objectId === '') return
  await tx.compressionObject.updateMany({ where: { jobId: job.id, objectId: job.objectId,
    state: { in: ['uploading', 'staged'] } }, data: { state: 'discard', nextCheck: new Date() } })
}

async function claim(): Promise<ClaimedValidation | null> {
  return await workerTransaction(async tx => {
    const now = new Date()
    const [row] = await tx.$queryRaw<Array<{ id: string } | undefined>>`
      SELECT id FROM compression_jobs
      WHERE status = 'validating'
        AND (validationLeaseExpiresAt IS NULL OR validationLeaseExpiresAt <= ${now})
      ORDER BY processingFinishedAt ASC, id ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED`
    if (!row) return null
    const lease = randomBytes(LEASE_TOKEN_BYTES).toString('base64url')
    const changed = await tx.compressionJob.updateMany({
      where: { id: row.id, status: 'validating',
        OR: [{ validationLeaseExpiresAt: null }, { validationLeaseExpiresAt: { lte: now } }] },
      data: { validationLeaseHash: tokenHash(lease),
        validationLeaseExpiresAt: new Date(now.getTime() + VALIDATION_LEASE_MS),
        validationAttempts: { increment: 1 }, errorCode: null },
    })
    if (!changed.count) return null
    const job = await tx.compressionJob.findUnique({ where: { id: row.id }, include: {
      file: { include: { connectedAccount: true, user: { select: { status: true } } } },
    } })
    if (!job) return null
    return { job, lease }
  })
}

// WHY: A decode can outlive the lease; renew it and abort the decode if the fence is lost.
async function renew(claimed: ClaimedValidation, { signal, lost }: {
  signal: AbortSignal; lost: AbortController
}): Promise<void> {
  try {
    for (;;) {
      await delay(VALIDATION_RENEW_MS, signal)
      if (signal.aborted) return
      const changed = await prisma.compressionJob.updateMany({
        where: validationWhere(claimed.job, claimed.lease),
        data: { validationLeaseExpiresAt: new Date(Date.now() + VALIDATION_LEASE_MS) },
      })
      if (changed.count !== 1) throw new Error('validation lease lost')
    }
  } catch {
    if (!signal.aborted) lost.abort()
  }
}

async function cancel(claimed: ClaimedValidation, code: string) {
  await workerTransaction(async tx => {
    const changed = await tx.compressionJob.updateMany({ where: validationWhere(claimed.job, claimed.lease),
      data: { ...resetAttempt, status: 'failed', errorCode: code, completedAt: new Date(),
        validationLeaseHash: null, validationLeaseExpiresAt: null } })
    if (!changed.count) return
    await detach(tx, claimed.job)
  })
}

async function fail(claimed: ClaimedValidation, { retry }: { retry: boolean }) {
  const { job, lease } = claimed
  const again = retry && job.validationAttempts < MAX_VALIDATION_ATTEMPTS
  await workerTransaction(async tx => {
    if (again) {
      await tx.compressionJob.updateMany({ where: validationWhere(job, lease), data: {
        validationLeaseExpiresAt: new Date(Date.now() + retryDelay(job.validationAttempts)),
        errorCode: VALIDATION_FAILED } })
      return
    }
    const changed = await tx.compressionJob.updateMany({ where: validationWhere(job, lease),
      data: { ...resetAttempt, status: 'failed', errorCode: VALIDATION_FAILED, completedAt: new Date(),
        validationLeaseHash: null, validationLeaseExpiresAt: null, validationAttempts: 0 } })
    if (!changed.count) return
    await detach(tx, job)
  })
}

function validationInterrupted(lost: AbortSignal, signal: AbortSignal): boolean {
  return lost.aborted || (signal.aborted && signal.reason instanceof DOMException && signal.reason.name === 'AbortError')
}

async function run(claimed: ClaimedValidation, { signal, validate }: ValidationRun) {
  const { job } = claimed
  // WHY: A deleted or superseded source cannot be validated; release its staged output.
  if (job.file.status !== 'active' || job.file.deletedAt !== null || job.file.user.status !== 'active') {
    await cancel(claimed, VALIDATION_CANCELLED)
    return
  }
  const lost = new AbortController()
  const stop = new AbortController()
  const workSignal = AbortSignal.any([signal, lost.signal])
  const renewal = renew(claimed, { signal: AbortSignal.any([signal, stop.signal]), lost })
  let hostSlot: HostSlotRelease | undefined
  try {
    hostSlot = await acquireHostSlot({ task: `${VALIDATION_TASK_PREFIX}${job.task}`, signal: workSignal })
    await validate(job, { lease: claimed.lease, signal: workSignal })
  } catch (error) {
    // WHY: A changed source or output is permanent; provider and decode failures may recover.
    if (validationInterrupted(lost.signal, signal)) return
    await fail(claimed, { retry: !(error instanceof HttpError) || error.status >= HTTP.INTERNAL_SERVER_ERROR }).catch(() => undefined)
  } finally {
    stop.abort()
    await renewal
    if (hostSlot !== undefined) await hostSlot().catch(() => undefined)
  }
}

async function drain({ signal, limit, validate }: ValidationRun & { limit: number }) {
  const deadline = Date.now() + VALIDATION_DRAIN_BUDGET_MS
  for (let index = 0; index < limit && !signal.aborted; index++) {
    const claimed = await claim()
    if (!claimed) return
    await run(claimed, { signal, validate })
    if (Date.now() >= deadline) return
  }
}

let draining: Promise<void> | null = null

// DESIGN: Serialize drainers so the validator's single-flight guard never rejects work.
export function drainValidations({ signal, limit = VALIDATION_BATCH, validate = validateAndStage }: {
  signal: AbortSignal; limit?: number; validate?: typeof validateAndStage
}): Promise<void> {
  if (draining) return draining
  draining = drain({ signal, limit, validate }).finally(() => { draining = null })
  return draining
}
