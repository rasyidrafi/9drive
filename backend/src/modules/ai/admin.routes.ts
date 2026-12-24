import { Router } from 'express'
import { z } from 'zod'
import { requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { backfillJobs, createWorker, enqueueJobs, getJob, listJobs, listWorkers, retryJob, setWorkerStatus } from './admin-service.js'

const idSchema = z.uuid()
const profileSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/)
const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  modelId: profileSchema,
  modelRevision: profileSchema,
  maxConcurrency: z.number().int().min(1).max(8),
})
const statusSchema = z.strictObject({ status: z.enum(['active', 'paused', 'revoked']) })
const enqueueSchema = z.strictObject({ workerId: idSchema, fileIds: z.array(idSchema).min(1).max(100) })
const backfillSchema = z.strictObject({ workerId: idSchema, cursor: idSchema.optional() })
const jobsQuerySchema = z.strictObject({ workerId: idSchema.optional() })

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

export const aiAdminRouter = Router()
aiAdminRouter.use(requireAuth, requireAdmin, (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  next()
})

aiAdminRouter.get('/workers', async (req: AuthRequest, res) => {
  res.json({ workers: await listWorkers(req.user!.id) })
})

aiAdminRouter.post('/workers', async (req: AuthRequest, res) => {
  res.status(201).json(await createWorker(req.user!.id, parse(createWorkerSchema, req.body)))
})

aiAdminRouter.patch('/workers/:id', async (req: AuthRequest, res) => {
  const { status } = parse(statusSchema, req.body)
  const worker = await setWorkerStatus(req.user!.id, parse(idSchema, req.params.id), status)
  res.json({ worker })
})

aiAdminRouter.post('/jobs', async (req: AuthRequest, res) => {
  const { workerId, fileIds } = parse(enqueueSchema, req.body)
  res.status(202).json(await enqueueJobs(req.user!.id, workerId, fileIds))
})

aiAdminRouter.post('/backfill', async (req: AuthRequest, res) => {
  const { workerId, cursor } = parse(backfillSchema, req.body)
  res.status(202).json(await backfillJobs(req.user!.id, workerId, cursor))
})

aiAdminRouter.get('/jobs', async (req: AuthRequest, res) => {
  const { workerId } = parse(jobsQuerySchema, req.query)
  res.json(await listJobs(req.user!.id, workerId))
})

aiAdminRouter.get('/jobs/:id', async (req: AuthRequest, res) => {
  res.json({ job: await getJob(req.user!.id, parse(idSchema, req.params.id)) })
})

aiAdminRouter.post('/jobs/:id/retry', async (req: AuthRequest, res) => {
  res.json(await retryJob(req.user!.id, parse(idSchema, req.params.id)))
})
