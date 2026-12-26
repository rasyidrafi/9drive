import { privateResponse } from '../../middleware/private-response.middleware.js'
import { requestCallback } from '../../middleware/express-callback.js'
import { type RequestHandler, Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAdmin,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { listCompression, publicPolicy, type WorkerView } from './admin-list.js'
import { listWorkers, register } from './auth.js'
import { manage } from './worker-lifecycle.js'
import { compressionTasks } from './policy.js'
import { decide } from './publication.js'
import { queueManual } from './queue.js'

const MAX_MIB = 2_147_483_647
const MAX_CURSOR_LENGTH = 1024
const MAX_ID_LENGTH = 64
const MAX_QUEUE_SELECTION = 1000
const MAX_WORKER_NAME_LENGTH = 80
const compressionStatuses = [
  'queued',
  'waiting',
  'leased',
  'validating',
  'review',
  'completed',
  'skipped',
  'discarded',
  'expired',
  'failed',
] as const

const policySchema = z.strictObject({
  automatic: z.boolean(),
  imageMiB: z.number().int().min(1).max(MAX_MIB),
  videoMiB: z.number().int().min(1).max(MAX_MIB),
  mode: z.enum(['review', 'replace']),
})

const listQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  status: z.enum(compressionStatuses).optional(),
})

const idSchema = z.string().min(1).max(MAX_ID_LENGTH)
const queueSelectionSchema = z.array(idSchema).max(MAX_QUEUE_SELECTION)
const queueSchema = z.strictObject({
  fileIds: queueSelectionSchema,
  folderIds: queueSelectionSchema,
  expectedMode: z.enum(['review', 'replace']),
})

const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_WORKER_NAME_LENGTH),
  tasks: z
    .array(z.enum(compressionTasks))
    .min(1)
    .max(compressionTasks.length)
    .refine((tasks) => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
})

const emptySchema = z.strictObject({})

type AdminDeps = {
  listWorkers: (userId: string) => Promise<WorkerView[]>
  register: typeof register
  manage: typeof manage
  queueManual: typeof queueManual
  decide: typeof decide
}

const defaultDeps: AdminDeps = { listWorkers, register, manage, queueManual, decide }

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

function parseEmptyBody(value: unknown) {
  return parse(emptySchema, value === undefined ? {} : value)
}

const requireActiveOwner: RequestHandler = requestCallback(async ([req, res, next]) => {
  const authRequest: AuthRequest = req
  const userId = authRequest.user?.id
  const user =
    userId != null && userId !== ''
      ? await prisma.user.findUnique({ where: { id: userId }, select: { status: true } })
      : null
  if (user?.status !== 'active') {
    res.status(HTTP.FORBIDDEN).json({ code: 'OWNER_INACTIVE', message: 'Active account required.' })
    return
  }
  next()
})

function mountOwnerRoutes(router: Router, deps: AdminDeps): void {
  router.get('/', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const query = parse(listQuerySchema, req.query)
    const workers = await deps.listWorkers(userId)
    res.json(await listCompression({ userId, query, workers }))
  })
}

function mountMutationRoutes(router: Router, deps: AdminDeps): void {
  router.patch('/policy', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(policySchema, req.body)
    const saved = await prisma.compressionPolicy.upsert({
      where: { userId },
      create: { userId, ...input },
      update: input,
      select: { automatic: true, imageMiB: true, videoMiB: true, mode: true },
    })
    res.json({ policy: publicPolicy(saved) })
  })

  router.post('/jobs', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(queueSchema, req.body)
    const result = await deps.queueManual({
      userId,
      fileIds: input.fileIds,
      folderIds: input.folderIds,
      expectedMode: input.expectedMode,
    })
    res.json({ queued: result.queued, skipped: result.skipped })
  })

  for (const action of ['replace', 'discard', 'retry'] as const) {
    router.post(`/jobs/:id/${action}`, requireActiveOwner, async (req, res) => {
      const userId = authenticatedUser(req).id
      const id = parse(idSchema, req.params.id)
      parseEmptyBody(req.body)
      await deps.decide({ userId, id, action })
      res.status(HTTP.NO_CONTENT).end()
    })
  }
}

function mountWorkerRoutes(router: Router, deps: AdminDeps): void {
  router.post('/workers', requireAdmin, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(createWorkerSchema, req.body)
    const result = await deps.register({ userId, name: input.name, tasks: input.tasks })
    res.status(HTTP.CREATED).json({ token: result.token })
  })

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    router.post(`/workers/:id/${action}`, requireAdmin, async (req, res) => {
      const userId = authenticatedUser(req).id
      const id = parse(idSchema, req.params.id)
      parseEmptyBody(req.body)
      await deps.manage({ userId, id, action })
      res.status(HTTP.NO_CONTENT).end()
    })
  }
}

export function createCompressionRouter(overrides: Partial<AdminDeps> = {}): Router {
  const deps: AdminDeps = { ...defaultDeps, ...overrides }
  const router = Router()

  router.use(privateResponse({ vary: ['Authorization'], nosniff: true }))
  router.use(requireAuth)
  mountOwnerRoutes(router, deps)
  mountMutationRoutes(router, deps)
  mountWorkerRoutes(router, deps)

  router.use(() => {
    throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  })

  return router
}

export const compressionRouter = createCompressionRouter()
