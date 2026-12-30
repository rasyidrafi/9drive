import { offersProfile, preferencesSchema, workerChoice, type WorkerChoice } from './worker-plan.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  requireActiveOwner,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { listCompression, publicPolicy, type WorkerView } from './admin-list.js'
import {
  listWorkers,
  MAX_COMPRESSION_CONCURRENCY,
  parseStoredTasks,
  register,
  validationError,
} from './auth.js'
import {
  type ResolvedRouting,
  builtinRoutingId,
  MAX_ROUTING_WORKER_ID_LENGTH,
  parseRouting,
  resolveRouting,
  routingModes,
} from './routing.js'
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
  preferences: preferencesSchema.optional(),
  automatic: z.boolean(),
  imageMiB: z.number().int().min(1).max(MAX_MIB),
  videoMiB: z.number().int().min(1).max(MAX_MIB),
  mode: z.enum(['review', 'replace']),
  confirmDeleteOriginal: z.boolean().optional(),
})

const listQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  page: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).optional(),
  status: z.enum(compressionStatuses).optional(),
  task: z.enum(compressionTasks).optional(),
}).refine(query => query.page === undefined || query.cursor === undefined, {
  path: ['page'],
  message: 'Use either a page number or a cursor, not both.',
})

const idSchema = z.string().min(1).max(MAX_ID_LENGTH)
const queueSelectionSchema = z.array(idSchema).max(MAX_QUEUE_SELECTION)
const queueSchema = z.strictObject({
  override: workerChoice.optional(),
  fileIds: queueSelectionSchema,
  folderIds: queueSelectionSchema,
  expectedMode: z.enum(['review', 'replace']),
})

const routingRuleSchema = z
  .strictObject({
    mode: z.enum(routingModes),
    workerId: z.string().min(1).max(MAX_ROUTING_WORKER_ID_LENGTH).optional(),
  })
  .superRefine((rule, context) => {
    if (rule.mode === 'specific' && (rule.workerId === undefined || rule.workerId === builtinRoutingId)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker required.' })
    } else if (rule.mode !== 'specific' && rule.workerId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker not allowed.' })
    }
  })

const routingBodySchema = z.strictObject({
  routing: z.strictObject({
    'image.compress': routingRuleSchema,
    'video.compress': routingRuleSchema,
  }),
})

const createWorkerSchema = z.strictObject({
  trusted: z.literal(true),
  name: z.string().trim().min(1).max(MAX_WORKER_NAME_LENGTH),
  tasks: z
    .array(z.enum(compressionTasks))
    .min(1)
    .max(compressionTasks.length)
    .refine((tasks) => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
  concurrency: z.number().int().min(1).max(MAX_COMPRESSION_CONCURRENCY).optional(),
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

async function validateSpecificRouting(userId: string, routing: ResolvedRouting): Promise<void> {
  const specific = Object.entries(routing)
    .filter(([, rule]) => rule.mode === 'specific')
  if (specific.length === 0) return
  const ids = [...new Set(specific.map(([, rule]) => rule.workerId ?? ''))]
  const rows = await prisma.registeredWorker.findMany({
    where: {
      userId,
      id: { in: ids },
      managedKey: null,
      status: { in: ['active', 'paused'] },
    },
    select: { id: true, compressionGrants: true },
  })
  const grants = new Map(rows.map(row => [row.id, parseStoredTasks(row.compressionGrants)]))
  for (const [task, rule] of specific) {
    if (!grants.get(rule.workerId ?? '')?.includes(task)) validationError()
  }
}

function mountOwnerRoutes(router: Router, deps: AdminDeps): void {
  router.get('/', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const query = parse(listQuerySchema, req.query)
    const workers = await deps.listWorkers(userId)
    res.json(await listCompression({ userId, query, workers }))
  })

  router.get('/routing', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const row = await prisma.compressionPolicy.findUnique({
      where: { userId },
      select: { routing: true },
    })
    res.json({ routing: resolveRouting(parseRouting(row?.routing)) })
  })

  router.patch('/routing', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(routingBodySchema, req.body)
    const routing = resolveRouting(input.routing)
    await validateSpecificRouting(userId, routing)
    const stored = JSON.stringify(routing)
    await prisma.compressionPolicy.upsert({
      where: { userId },
      create: { userId, routing: stored },
      update: { routing: stored },
    })
    res.json({ routing })
  })
}

function checkedWorker(workers: WorkerView[], choice: WorkerChoice) {
  const worker = workers.find(item => item.id === choice.workerId)
  if (!worker || !offersProfile(worker, choice.profileId)) validationError()
  return worker
}

function mountMutationRoutes(router: Router, deps: AdminDeps): void {
  router.patch('/policy', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const { preferences, confirmDeleteOriginal, ...policy } = parse(policySchema, req.body)
    if (policy.mode === 'replace' && confirmDeleteOriginal !== true) validationError()
    if (preferences) {
      const workers = await deps.listWorkers(userId)
      for (const choice of preferences) checkedWorker(workers, choice)
    }
    const stored = { ...policy, mode: policy.mode === 'replace' ? 'replace-v2' : policy.mode }
    const input = preferences ? { ...stored, workerPlan: JSON.stringify({ preferences }) } : stored
    const saved = await prisma.compressionPolicy.upsert({
      where: { userId },
      create: { userId, ...input },
      update: input,
      select: { automatic: true, imageMiB: true, videoMiB: true, mode: true, workerPlan: true },
    })
    res.json({ policy: publicPolicy(saved) })
  })

  router.post('/jobs', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(queueSchema, req.body)
    const worker = input.override ? checkedWorker(await deps.listWorkers(userId), input.override) : undefined
    if (worker?.paused || worker?.tasks.length === 0) validationError()
    const result = await deps.queueManual({
      ...(worker && input.override ? { override: { choice: input.override, tasks: worker.tasks } } : {}),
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
  router.post('/workers', requireActiveOwner, async (req, res) => {
    const userId = authenticatedUser(req).id
    const input = parse(createWorkerSchema, req.body)
    const result = await deps.register({
      userId,
      name: input.name,
      tasks: input.tasks,
      ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
    })
    res.status(HTTP.CREATED).json({ token: result.token })
  })

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    router.post(`/workers/:id/${action}`, requireActiveOwner, async (req, res) => {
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
