import { readWorkerLease } from '../workers/lease-header.js'
import { renewalProgress } from '../workers/progress.js'
import { AI_SCHEMA_VERSION } from '../workers/v2.discovery.js'
import { HTTP } from '../../utils/http-status.js'
import { setTimeout as delay } from 'node:timers/promises'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { actOnLease, claimJob, invalidLease, jobNotFound, type LeaseAction } from './job-service.js'
import { waitForQueue } from './queue.js'
import { authenticatedWorker, requireWorker } from './worker-auth.js'

export const jobRouter = Router()

const MAX_CLAIM_WAIT_SECONDS = 20
const MS_PER_SECOND = 1_000
const MAX_WORK_POLL_MS = 1_000
const MAX_LEASE_TOKEN_LENGTH = 256

const claimSchema = z.strictObject({
  waitSeconds: z.number().int().min(0).max(MAX_CLAIM_WAIT_SECONDS).optional(),
})
const failSchema = z.strictObject({
  code: z.enum(['UNSUPPORTED', 'INVALID_INPUT', 'TEMPORARY', 'INFERENCE_FAILED']),
  retryable: z.boolean(),
})
const completeSchema = z.strictObject({ schemaVersion: z.literal(AI_SCHEMA_VERSION), result: z.record(z.string(), z.unknown()) })
const emptySchema = z.strictObject({})
const jobId = z.uuid()

function parseBody<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid job request.')
  return parsed.data
}

async function waitForWork(ms: number, signal: AbortSignal) {
  const start = performance.now()
  try {
    await waitForQueue(ms, signal)
  } catch {
    // WHY: A wakeup transport failure must not affect queue availability or leak details.
    if (signal.aborted) return
    try {
      await delay(Math.max(0, ms - (performance.now() - start)), undefined, { signal })
    } catch {
      // WHY: The response closed during the fallback wait.
    }
  }
}

jobRouter.post('/claim', requireWorker, async (req, res) => {
  const { waitSeconds = 0 } = parseBody(claimSchema, req.body === undefined ? {} : req.body)
  const abort = new AbortController()
  const onClose = () => abort.abort()
  const closed = () => abort.signal.aborted || res.destroyed
  const deadline = performance.now() + waitSeconds * MS_PER_SECOND
  res.once('close', onClose)
  if (res.destroyed) abort.abort()
  try {
    while (!closed()) {
      const job = await claimJob(authenticatedWorker(req), abort.signal)
      if (closed()) return
      const remaining = deadline - performance.now()
      if (job || remaining <= 0) {
        res.json({ job })
        return
      }
      // WHY: MySQL remains authoritative even with missed wakeups or no Redis.
      await waitForWork(Math.min(remaining, MAX_WORK_POLL_MS), abort.signal)
    }
  } finally {
    res.off('close', onClose)
  }
})

function leaseAction(req: Request, action: LeaseAction) {
  const id = jobId.safeParse(req.params.id)
  const token = readWorkerLease(req)
  if (!id.success) throw jobNotFound()
  if (token == null || token === '' || token.length > MAX_LEASE_TOKEN_LENGTH)
    throw invalidLease()
  return actOnLease(authenticatedWorker(req), { id: id.data, rawToken: token, action })
}

jobRouter.post('/jobs/:id/renew', requireWorker, async (req, res) => {
  const progress = renewalProgress(req.body)
  res.json(await leaseAction(req, { kind: 'renew', progress }))
})

jobRouter.post('/jobs/:id/cancel', requireWorker, async (req, res) => {
  parseBody(emptySchema, req.body)
  res.json(await leaseAction(req, { kind: 'release' }))
})

jobRouter.post('/jobs/:id/retry', requireWorker, async (req, res) => {
  parseBody(emptySchema, req.body)
  res.json(await leaseAction(req, { kind: 'fail', code: 'TEMPORARY', retryable: true }))
})

jobRouter.post('/jobs/:id/fail', requireWorker, async (req, res) => {
  res.json(await leaseAction(req, { kind: 'fail', ...parseBody(failSchema, req.body) }))
})

jobRouter.post('/jobs/:id/complete', requireWorker, async (req, res) => {
  const { result } = parseBody(completeSchema, req.body)
  res.json(await leaseAction(req, { kind: 'complete', result }))
})
