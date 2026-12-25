import express, { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { prisma } from '../../config/prisma.js'
import { authenticate, heartbeat, type Worker } from './auth.js'
import { claim, checkLease, renew } from './scheduler.js'
import { conflict, inspectSource } from './provider.js'
import { stream } from './streams.js'
import { endAttempt } from './publication.js'
import { appendChunk, finish, leaseWhere, openUpload } from './transfer.js'
import { chunkSize, compressionTasks, savesEnough } from './policy.js'

export const compressionWorker = Router()
const tasks = z.array(z.enum(compressionTasks)).min(1).max(2)
const declaration = z.object({ sizeBytes: z.string().regex(/^[1-9]\d{0,17}$/),
  mimeType: z.enum(['image/webp', 'video/mp4']), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
function header(req: Request, name: string) {
  const values = req.headersDistinct[name]
  if (values?.length !== 1 || values[0].length > 1024) throw new HttpError(401, 'COMPRESSION_AUTH', 'Missing or ambiguous header.')
  return values[0]
}
compressionWorker.use(async (req, res, next) => {
  const auth = header(req, 'authorization')
  if (!auth.startsWith('Bearer ')) throw new HttpError(401, 'COMPRESSION_AUTH', 'Authorization required.')
  res.set('Cache-Control', 'private, no-store')
  res.locals.worker = await authenticate(auth.slice(7))
  next()
})
compressionWorker.post('/heartbeat', async (req, res) => {
  const body = z.object({ tasks, capacity: z.literal(1) }).parse(req.body)
  await heartbeat(res.locals.worker, body.tasks)
  res.json({})
})
compressionWorker.post('/claim', async (_req, res) => {
  res.json({ job: await claim(res.locals.worker) })
})
function scope(req: Request, res: Response) {
  const worker: Worker = res.locals.worker
  const id = z.string().uuid().parse(req.params.id)
  const lease = header(req, 'x-compression-lease')
  return { worker, id, lease, check: () => checkLease(worker, id, lease) }
}
compressionWorker.post('/jobs/:id/renew', async (req, res) => {
  const { worker, id, lease } = scope(req, res)
  await renew(worker, id, lease)
  res.json({})
})
compressionWorker.get('/jobs/:id/input', async (req, res) => {
  const { check } = scope(req, res)
  const job = await check()
  if (job.status !== 'leased') conflict()
  const info = await inspectSource(job)
  const changed = await prisma.compressionJob.updateMany({ where: { ...leaseWhere(job), sourceEtag: job.sourceEtag }, data: { sourceEtag: info.etag } })
  if (!changed.count) conflict()
  await stream(req, res, job, info, check)
})
compressionWorker.post('/jobs/:id/skip', async (req, res) => {
  const reason = z.enum(['unsupported', 'insufficient']).parse(req.body?.reason)
  const job = await scope(req, res).check()
  await endAttempt(job, reason === 'unsupported' ? 'UNSUPPORTED' : 'INSUFFICIENT_SAVINGS', 'skip')
  res.json({})
})
compressionWorker.post('/jobs/:id/fail', async (req, res) => {
  await endAttempt(await scope(req, res).check(), 'WORKER_FAILED', 'retry')
  res.json({})
})
compressionWorker.post('/jobs/:id/output', async (req, res) => {
  const job = await scope(req, res).check()
  const { sizeBytes, mimeType, sha256 } = declaration.parse(req.body)
  const size = BigInt(sizeBytes)
  if (!savesEnough(job.originalBytes, size)) {
    await endAttempt(job, 'INSUFFICIENT_SAVINGS', 'skip')
    conflict()
  }
  try {
    res.json({ offset: await openUpload(job, size, mimeType, sha256), chunkSize })
  } catch (e) {
    if (e instanceof HttpError && e.code === 'INSUFFICIENT_STORAGE') await endAttempt(job, e.code, 'fail')
    throw e
  }
})
compressionWorker.put('/jobs/:id/output', async (req, res, next) => {
  await scope(req, res).check()
  next()
}, express.raw({ type: () => true, inflate: false, limit: chunkSize }), async (req, res) => {
  const job = await scope(req, res).check()
  res.json({ offset: await appendChunk(job, header(req, 'content-range'), req.body) })
})
compressionWorker.post('/jobs/:id/complete', async (req, res) => {
  const { check } = scope(req, res)
  const job = await check()
  const controller = new AbortController()
  const timer = setInterval(() => { void check().catch(() => controller.abort()) }, 15_000)
  try {
    await finish(job, AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]), check)
    res.json({})
  } finally { clearInterval(timer) }
})
