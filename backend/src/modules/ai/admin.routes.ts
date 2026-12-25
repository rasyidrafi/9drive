import { builtinRouter } from './builtins.routes.js'
import { Router } from 'express'
import { z } from 'zod'
import { requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { grantSchema, modelAgnosticTasks } from './tasks.js'
import {
  backfillJobs, cancelJob, createWorker, deleteJobResult, enqueueJobs,
  getJob, listFileTasks, listJobs, listWorkers, reprocessJob, retryJob, setWorkerStatus,
} from './admin-service.js'

const idSchema = z.uuid()
const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  maxConcurrency: z.number().int().min(1).max(8),
  grants: enrollmentGrantsSchema,
  faceConsent: z.literal(true).optional(),
}).refine(input => input.grants.some(grant => grant.task === 'face.analysis') === Boolean(input.faceConsent))
const statusSchema = z.strictObject({ status: z.enum(['active', 'paused', 'revoked']) })
const target = z.strictObject({ workerId: idSchema, grant: grantSchema, faceConsent: z.literal(true).optional(), videoFaceConsent: z.literal(true).optional() })
  .refine(input => !input.videoFaceConsent || input.faceConsent)
  .refine(input => (input.grant.task === 'face.analysis') === Boolean(input.faceConsent))
const taskTarget = z.strictObject({ grant: z.strictObject({ task: z.enum(modelAgnosticTasks) }) })
const enqueueSchema = z.union([
  target.safeExtend({ fileIds: z.array(idSchema).min(1).max(100) }),
  taskTarget.safeExtend({ fileIds: z.array(idSchema).min(1).max(100) }),
])
const backfillSchema = z.union([
  target.safeExtend({ cursor: idSchema.optional() }),
  taskTarget.safeExtend({ cursor: idSchema.optional() }),
])
const retrySchema = z.strictObject({ faceConsent: z.literal(true).optional(), videoFaceConsent: z.literal(true).optional() })
const reprocessSchema = retrySchema.extend({ consent: z.literal(true) })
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

aiAdminRouter.use('/builtins', builtinRouter)

aiAdminRouter.get('/workers', async (req: AuthRequest, res) => {
  res.json({ workers: await listWorkers(req.user!.id, req.query.external === 'true') })
})

aiAdminRouter.post('/workers', async (req: AuthRequest, res) => {
  const { faceConsent: _consent, ...config } = parse(createWorkerSchema, req.body)
  res.status(201).json(await createWorker(req.user!.id, config))
})

aiAdminRouter.patch('/workers/:id', async (req: AuthRequest, res) => {
  const { status } = parse(statusSchema, req.body)
  const worker = await setWorkerStatus(req.user!.id, parse(idSchema, req.params.id), status)
  res.json({ worker })
})

aiAdminRouter.post('/jobs', async (req: AuthRequest, res) => {
  const input = parse(enqueueSchema, req.body)
  res.status(202).json(await enqueueJobs(req.user!.id, input, input.fileIds))
})

aiAdminRouter.post('/backfill', async (req: AuthRequest, res) => {
  const input = parse(backfillSchema, req.body)
  res.status(202).json(await backfillJobs(req.user!.id, input, input.cursor))
})

aiAdminRouter.get('/jobs', async (req: AuthRequest, res) => {
  const { workerId } = parse(jobsQuerySchema, req.query)
  res.json(await listJobs(req.user!.id, workerId))
})

aiAdminRouter.get('/jobs/:id', async (req: AuthRequest, res) => {
  res.json({ job: await getJob(req.user!.id, parse(idSchema, req.params.id)) })
})

aiAdminRouter.get('/files/:fileId/results', async (req: AuthRequest, res) => {
  res.json(await listFileTasks(req.user!.id, parse(idSchema, req.params.fileId), true))
})

aiAdminRouter.get('/files/:fileId/tasks', async (req: AuthRequest, res) => {
  res.json(await listFileTasks(req.user!.id, parse(idSchema, req.params.fileId)))
})

aiAdminRouter.post('/jobs/:id/retry', async (req: AuthRequest, res) => {
  const { faceConsent, videoFaceConsent } = parse(retrySchema, req.body ?? {})
  res.json(await retryJob(req.user!.id, parse(idSchema, req.params.id), faceConsent, videoFaceConsent))
})

aiAdminRouter.post('/jobs/:id/cancel', async (req: AuthRequest, res) => {
  res.json(await cancelJob(req.user!.id, parse(idSchema, req.params.id)))
})

aiAdminRouter.post('/jobs/:id/reprocess', async (req: AuthRequest, res) => {
  const { faceConsent, videoFaceConsent } = parse(reprocessSchema, req.body)
  res.json(await reprocessJob(req.user!.id, parse(idSchema, req.params.id), faceConsent, videoFaceConsent))
})

aiAdminRouter.delete('/jobs/:id/result', async (req: AuthRequest, res) => {
  res.json(await deleteJobResult(req.user!.id, parse(idSchema, req.params.id)))
})
