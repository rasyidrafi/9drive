import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { builtinRouter } from './builtins.routes.js'
import { Router } from 'express'
import { z } from 'zod'
import {
  requireAdmin,
  requireAuth,
  authenticatedUser,
  type AuthRequest,
} from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { backfillCursorSchema } from './backfill-cursor.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { grantSchema, modelAgnosticTasks } from './tasks.js'
import {
  backfillJobs,
  cancelJob,
  createWorker,
  deleteJobResult,
  enqueueJobs,
  getJob,
  listFileTasks,
  listJobs,
  listWorkers,
  reprocessJob,
  retryJob,
  setWorkerStatus,
} from './admin-service.js'

const MAX_WORKER_NAME_LENGTH = 80
const MAX_WORKER_CONCURRENCY = 8
const MAX_BATCH_FILE_IDS = 100
const idSchema = z.uuid()
const createWorkerSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(MAX_WORKER_NAME_LENGTH),
    maxConcurrency: z.number().int().min(1).max(MAX_WORKER_CONCURRENCY),
    grants: enrollmentGrantsSchema,
    faceConsent: z.literal(true).optional(),
  })
  .refine(
    (input) =>
      input.grants.some((grant) => grant.task === 'face.analysis') === Boolean(input.faceConsent),
  )
const statusSchema = z.strictObject({ status: z.enum(['active', 'paused', 'revoked']) })
const pinnedTarget = z
  .strictObject({
    workerId: idSchema,
    grant: grantSchema.extend({ task: grantSchema.shape.task.exclude(modelAgnosticTasks) }),
    faceConsent: z.literal(true).optional(),
    videoFaceConsent: z.literal(true).optional(),
  })
  .refine((input) => !input.videoFaceConsent || input.faceConsent)
  .refine((input) => (input.grant.task === 'face.analysis') === Boolean(input.faceConsent))
const openTarget = z.strictObject({ grant: z.strictObject({ task: z.enum(modelAgnosticTasks) }) })
const enqueueSchema = z.union([
  pinnedTarget.safeExtend({ fileIds: z.array(idSchema).min(1).max(MAX_BATCH_FILE_IDS) }),
  openTarget.safeExtend({ fileIds: z.array(idSchema).min(1).max(MAX_BATCH_FILE_IDS) }),
])
const backfillSchema = z.union([
  pinnedTarget.safeExtend({ cursor: backfillCursorSchema.optional() }),
  openTarget.safeExtend({ cursor: backfillCursorSchema.optional() }),
])
const retrySchema = z.strictObject({
  faceConsent: z.literal(true).optional(),
  videoFaceConsent: z.literal(true).optional(),
})
const reprocessSchema = retrySchema.extend({
  consent: z.literal(true), expectedResultId: idSchema.optional(), confirmReplace: z.boolean().optional(),
})
const jobsQuerySchema = z.strictObject({ workerId: idSchema.optional() })

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

export const aiAdminRouter = Router()
aiAdminRouter.use(privateResponse(), requireAuth, requireAdmin)

aiAdminRouter.use('/builtins', builtinRouter)

aiAdminRouter.get('/workers', async (req: AuthRequest, res) => {
  res.json({ workers: await listWorkers(authenticatedUser(req).id, req.query.external === 'true') })
})

aiAdminRouter.post('/workers', async (req: AuthRequest, res) => {
  const { faceConsent: _consent, ...config } = parse(createWorkerSchema, req.body)
  res.status(HTTP.CREATED).json(await createWorker(authenticatedUser(req).id, config))
})

aiAdminRouter.patch('/workers/:id', async (req: AuthRequest, res) => {
  const { status } = parse(statusSchema, req.body)
  const worker = await setWorkerStatus({
    userId: authenticatedUser(req).id,
    id: parse(idSchema, req.params.id),
    status,
  })
  res.json({ worker })
})

aiAdminRouter.post('/jobs', async (req: AuthRequest, res) => {
  const input = parse(enqueueSchema, req.body)
  res.status(HTTP.ACCEPTED).json(
    await enqueueJobs({
      userId: authenticatedUser(req).id,
      target: input,
      fileIds: input.fileIds,
    }),
  )
})

aiAdminRouter.post('/backfill', async (req: AuthRequest, res) => {
  const input = parse(backfillSchema, req.body)
  res.status(HTTP.ACCEPTED).json(
    await backfillJobs({
      userId: authenticatedUser(req).id,
      target: input,
      cursor: input.cursor,
    }),
  )
})

aiAdminRouter.get('/jobs', async (req: AuthRequest, res) => {
  const { workerId } = parse(jobsQuerySchema, req.query)
  res.json(await listJobs(authenticatedUser(req).id, workerId))
})

aiAdminRouter.get('/jobs/:id', async (req: AuthRequest, res) => {
  res.json({ job: await getJob(authenticatedUser(req).id, parse(idSchema, req.params.id)) })
})

aiAdminRouter.get('/files/:fileId/results', async (req: AuthRequest, res) => {
  res.json(
    await listFileTasks({
      userId: authenticatedUser(req).id,
      fileId: parse(idSchema, req.params.fileId),
      includeResults: true,
    }),
  )
})

aiAdminRouter.get('/files/:fileId/tasks', async (req: AuthRequest, res) => {
  res.json(
    await listFileTasks({
      userId: authenticatedUser(req).id,
      fileId: parse(idSchema, req.params.fileId),
    }),
  )
})

aiAdminRouter.post('/jobs/:id/retry', async (req: AuthRequest, res) => {
  const { faceConsent, videoFaceConsent } = parse(retrySchema, req.body ?? {})
  res.json(
    await retryJob({
      userId: authenticatedUser(req).id,
      id: parse(idSchema, req.params.id),
      faceConsent,
      videoFaceConsent,
    }),
  )
})

aiAdminRouter.post('/jobs/:id/cancel', async (req: AuthRequest, res) => {
  res.json(await cancelJob(authenticatedUser(req).id, parse(idSchema, req.params.id)))
})

aiAdminRouter.post('/jobs/:id/reprocess', async (req: AuthRequest, res) => {
  const { consent: _consent, ...options } = parse(reprocessSchema, req.body)
  res.json(
    await reprocessJob({
      userId: authenticatedUser(req).id,
      id: parse(idSchema, req.params.id),
      ...options,
    }),
  )
})

aiAdminRouter.delete('/jobs/:id/result', async (req: AuthRequest, res) => {
  res.json(await deleteJobResult(authenticatedUser(req).id, parse(idSchema, req.params.id)))
})
