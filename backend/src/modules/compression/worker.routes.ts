import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { env } from '../../config/env.js'
import { handoffValidated } from './worker-proof.js'
import { skipDetails } from './skip.js'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { requestCallback } from '../../middleware/express-callback.js'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { authenticate, heartbeat, MAX_COMPRESSION_CONCURRENCY, type Worker } from './auth.js'
import { parseRenewal, recordStage } from './stage-progress.js'
import { claim, checkLease, renew } from './scheduler.js'
import { conflict } from './provider.js'
import { directRequest, directTransfer } from './direct.js'
import { endAttempt } from './publication.js'
import { openUpload } from './transfer.js'
import { tokenHash } from '../workers/runtime.js'
import { FAILURE_CODES, isFailureCode, type CompressionFailureCode } from './failure-codes.js'
import { ackClip, planClip } from './review-clips.js'
import { chunkSize, compressionTasks, outputFormats, acceptsOutputSize } from './policy.js'
import { capabilitiesSchema, resourceSchema } from '../media/heartbeat-schema.js'

export const compressionWorker = Router()
type WorkerLocals = { worker: Worker }
type WorkerResponse = Response<unknown, WorkerLocals>
type WorkerRequestArgs = [Request, WorkerResponse, NextFunction]
const MAX_HEADER_LENGTH = 1024
const BEARER_PREFIX = 'Bearer '
const tasks = z.array(z.enum(compressionTasks)).min(1).max(2)
const declaration = z.object({ sizeBytes: z.string().regex(/^[1-9]\d{0,17}$/),
  mimeType: z.enum(outputFormats), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
function header(values: string[] | undefined) {
  if (values?.length !== 1 || values[0].length > MAX_HEADER_LENGTH) throw new HttpError(HTTP.UNAUTHORIZED, 'COMPRESSION_AUTH', 'Missing or ambiguous header.')
  return values[0]
}
compressionWorker.use(requestCallback(async ([req, res, next]: WorkerRequestArgs) => {
  const auth = header(req.headersDistinct.authorization)
  if (!auth.startsWith(BEARER_PREFIX)) throw new HttpError(HTTP.UNAUTHORIZED, 'COMPRESSION_AUTH', 'Authorization required.')
  res.set('Cache-Control', 'private, no-store')
  res.locals.worker = await authenticate(auth.slice(BEARER_PREFIX.length))
  if (res.locals.worker.userId === null || env.TRUSTED_COMPRESSION_WORKER_ID?.split(',').includes(res.locals.worker.id) !== true) {
    throw new HttpError(HTTP.FORBIDDEN, 'COMPRESSION_WORKER_UNTRUSTED', 'A trusted compression worker is required.')
  }
  next()
}))
compressionWorker.post('/heartbeat', async (req, res: WorkerResponse) => {
  const { capabilities } = z.strictObject({ protocolVersion: z.literal(2), capabilities: z.strictObject({
    tasks, concurrency: z.number().int().min(1).max(MAX_COMPRESSION_CONCURRENCY),
    capabilities: capabilitiesSchema.optional(), resources: resourceSchema.optional(),
  }) }).parse(req.body)
  await heartbeat(res.locals.worker, capabilities)
  res.json({})
})
compressionWorker.post('/claim', async (req, res: WorkerResponse) => {
  const { maxInputBytes } = z.strictObject({ maxInputBytes: z.string().regex(/^(0|[1-9]\d{0,18})$/).optional() }).parse(req.body ?? {})
  const job = await claim(res.locals.worker, maxInputBytes === undefined ? undefined : BigInt(maxInputBytes))
  if (job?.task === 'video.compress') res.set('X-Review-Clip-Seconds', '5')
  res.set('X-Compression-Stages', '1')
  res.json({ job: job ? { ...job, directS3: true } : job })
})
function scope(req: Request, res: WorkerResponse) {
  const { worker } = res.locals
  const id = z.string().uuid().parse(req.params.id)
  const proof = { id, lease: header(req.headersDistinct['x-worker-lease']) }
  return { worker, proof, check: () => checkLease(worker, proof) }
}
compressionWorker.post('/jobs/:id/renew', async (req, res: WorkerResponse) => {
  const { worker, proof } = scope(req, res)
  const { value, progress } = parseRenewal(req.body)
  await renew(worker, { ...proof, progress })
  recordStage(proof.id, { hash: tokenHash(proof.lease), value })
  res.json({})
})
compressionWorker.post('/jobs/:id/direct', async (req, res: WorkerResponse) => {
  const { check } = scope(req, res)
  const request = directRequest.parse(req.body)
  const job = await check()
  const transfer = await directTransfer(job, request).catch(async (error: unknown) => {
    if (error instanceof DirectStorageUnsupported) await endAttempt(job, { code: error.code, outcome: 'fail' })
    throw error
  })
  if ('url' in transfer) {
    // WHY: Metadata requests and signing can outlive a lease or credential.
    const auth = header(req.headersDistinct.authorization)
    const authorized = await authenticate(auth.slice(BEARER_PREFIX.length))
    if (authorized.id !== job.workerId || authorized.userId !== job.userId) conflict()
    const live = await check()
    if (live.objectId !== job.objectId || live.sourceVersion !== job.sourceVersion || live.status !== job.status) conflict()
  }
  res.json(transfer)
})
compressionWorker.post('/jobs/:id/skip', async (req, res: WorkerResponse) => {
  const { reason, detail } = z.object({
    reason: z.enum(['unsupported', 'insufficient']), detail: z.enum(skipDetails).optional(),
  }).parse(req.body)
  const job = await scope(req, res).check()
  const code = reason === 'insufficient' ? 'INSUFFICIENT_SAVINGS' : detail ?? 'DECODE_FAILED'
  await endAttempt(job, { code, outcome: reason === 'insufficient' ? 'skip' : 'fail' })
  res.json({})
})
// WHY: failureCodes is the allowlist shared with the worker client; unknown or missing codes are rejected by zod or defaulted below, never stored as free text.
const failureCodes = z.enum(FAILURE_CODES)
const failBody = z.strictObject({ code: failureCodes.optional() })
const DEFAULT_FAILURE_CODE: CompressionFailureCode = 'WORKER_FAILED'
function failureCodeOf(body: unknown): CompressionFailureCode {
  const { code } = failBody.parse(body ?? {})
  return isFailureCode(code) ? code : DEFAULT_FAILURE_CODE
}
compressionWorker.post('/jobs/:id/fail', async (req, res: WorkerResponse) => {
  const code = failureCodeOf(req.body)
  await endAttempt(await scope(req, res).check(), { code, outcome: 'retry' })
  res.json({})
})
compressionWorker.post(['/jobs/:id/cancel', '/jobs/:id/retry'], async (req, res: WorkerResponse) => {
  const code = failureCodeOf(req.body)
  await endAttempt(await scope(req, res).check(), { code, outcome: 'retry' })
  res.json({})
})
compressionWorker.post('/jobs/:id/output', async (req, res: WorkerResponse) => {
  const job = await scope(req, res).check()
  const { sizeBytes, mimeType, sha256 } = declaration.parse(req.body)
  const size = BigInt(sizeBytes)
  if (!acceptsOutputSize({ task: job.task, input: job.originalBytes, output: size })) {
    await endAttempt(job, { code: 'INSUFFICIENT_SAVINGS', outcome: 'skip' })
    conflict()
  }
  try {
    res.json({ offset: await openUpload(job, { size, mime: mimeType, sha256 }), chunkSize })
  } catch (error) {
    if (error instanceof HttpError && error.code === 'INSUFFICIENT_STORAGE') await endAttempt(job, { code: error.code, outcome: 'fail' })
    throw error
  }
})
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const clipSide = z.enum(['original', 'output'])
const clipPlan = z.strictObject({ sizeBytes: z.string().regex(/^[1-9]\d{0,17}$/) })
compressionWorker.post('/jobs/:id/clip/:side', async (req, res: WorkerResponse) => {
  const side = clipSide.parse(req.params.side)
  const { sizeBytes } = clipPlan.parse(req.body)
  const { ticket } = await planClip(await scope(req, res).check(), { side, sizeBytes: BigInt(sizeBytes) })
  res.json({ ticket })
})
compressionWorker.put('/jobs/:id/clip/:side', async (req, res: WorkerResponse) => {
  const side = clipSide.parse(req.params.side)
  await ackClip(await scope(req, res).check(), side)
  res.json({ ok: true })
})
compressionWorker.post('/jobs/:id/complete', async (req, res: WorkerResponse) => {
  const proof = z.strictObject({ sourceDigest: digest, outputDigest: digest, repaired: z.boolean(), normalized: z.boolean() }).parse(req.body)
  const job = await scope(req, res).check()
  const credentialHash = tokenHash(header(req.headersDistinct.authorization).slice(BEARER_PREFIX.length))
  await handoffValidated(job, { ...proof, credentialHash })
  res.json({})
})
