import { skipDetails } from './skip.js'
import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { requestCallback } from '../../middleware/express-callback.js'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { prisma } from '../../config/prisma.js'
import { authenticate, heartbeat, MAX_COMPRESSION_CONCURRENCY, type Worker } from './auth.js'
import { parseRenewal, recordStage } from './stage-progress.js'
import { claim, checkLease, renew } from './scheduler.js'
import { conflict, inspectSource } from './provider.js'
import { directRequest, directTransfer } from './direct.js'
import { stream } from './streams.js'
import { endAttempt } from './publication.js'
import { clipLimit, saveClip } from './review-clips.js'
import { appendChunk, handoff, leaseWhere, openUpload } from './transfer.js'
import { tokenHash } from '../workers/runtime.js'
import { chunkSize, compressionTasks, outputFormats, savesEnough } from './policy.js'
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
  res.json(await directTransfer(job, request))
})
compressionWorker.get('/jobs/:id/input', async (req, res: WorkerResponse) => {
  const { check } = scope(req, res)
  const job = await check()
  if (job.status !== 'leased') conflict()
  const info = await inspectSource(job)
  const changed = await prisma.compressionJob.updateMany({ where: { ...leaseWhere(job), sourceEtag: job.sourceEtag }, data: { sourceEtag: info.etag } })
  if (!changed.count) conflict()
  await stream(res, { range: req.header('Range'), job, info, check })
})
compressionWorker.post('/jobs/:id/skip', async (req, res: WorkerResponse) => {
  const { reason, detail } = z.object({
    reason: z.enum(['unsupported', 'insufficient']), detail: z.enum(skipDetails).optional(),
  }).parse(req.body)
  const job = await scope(req, res).check()
  const code = reason === 'insufficient' ? 'INSUFFICIENT_SAVINGS' : detail ?? 'UNSUPPORTED'
  await endAttempt(job, { code, outcome: 'skip' })
  res.json({})
})
compressionWorker.post('/jobs/:id/fail', async (req, res: WorkerResponse) => {
  z.strictObject({}).parse(req.body ?? {})
  await endAttempt(await scope(req, res).check(), { code: 'WORKER_FAILED', outcome: 'retry' })
  res.json({})
})
compressionWorker.post(['/jobs/:id/cancel', '/jobs/:id/retry'], async (req, res: WorkerResponse) => {
  z.strictObject({}).parse(req.body ?? {})
  await endAttempt(await scope(req, res).check(), { code: 'WORKER_FAILED', outcome: 'retry' })
  res.json({})
})
compressionWorker.post('/jobs/:id/output', async (req, res: WorkerResponse) => {
  const job = await scope(req, res).check()
  const { sizeBytes, mimeType, sha256 } = declaration.parse(req.body)
  const size = BigInt(sizeBytes)
  if (!savesEnough(job.originalBytes, size)) {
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
compressionWorker.put('/jobs/:id/output', requestCallback(async ([req, res, next]: WorkerRequestArgs) => {
  await scope(req, res).check()
  next()
}), express.raw({ type: () => true, inflate: false, limit: chunkSize }), async (req, res: WorkerResponse) => {
  const job = await scope(req, res).check()
  const chunk: unknown = req.body
  res.json({ offset: await appendChunk(job, { range: header(req.headersDistinct['content-range']), chunk }) })
})
compressionWorker.put('/jobs/:id/clip/:side', requestCallback(async ([req, res, next]: WorkerRequestArgs) => {
  await scope(req, res).check()
  next()
}), express.raw({ type: 'video/mp4', inflate: false, limit: clipLimit }), async (req, res: WorkerResponse) => {
  const side = z.enum(['original', 'output']).parse(req.params.side)
  const { check } = scope(req, res)
  await saveClip(await check(), { side, bytes: req.body })
  await check()
  res.json({})
})
async function handedOff(worker: Worker, proof: { id: string; lease: string; normalized: boolean }): Promise<boolean> {
  // WHY: Handoff releases the lease expiry, so replay only the original worker's proof.
  const job = await prisma.compressionJob.findFirst({ where: {
    id: proof.id, workerId: worker.id, leaseHash: tokenHash(proof.lease), normalized: proof.normalized,
    status: { in: ['validating', 'review', 'completed'] },
    ...(worker.userId === null ? {} : { userId: worker.userId, task: { in: worker.tasks } }),
  }, select: { id: true } })
  return job !== null
}
compressionWorker.post('/jobs/:id/complete', async (req, res: WorkerResponse) => {
  const { worker, proof } = scope(req, res)
  const { normalized } = z.object({ normalized: z.boolean().default(false) }).parse(req.body ?? {})
  try {
    const job = await checkLease(worker, proof)
    await handoff(job, { normalized })
  } catch (error) {
    // WHY: Two identical completions can race during the atomic handoff.
    if (!(error instanceof HttpError) || error.status !== HTTP.CONFLICT ||
        !await handedOff(worker, { ...proof, normalized })) throw error
  }
  res.json({})
})
