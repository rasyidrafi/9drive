import { Router } from 'express'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import {
  builtinRoutingId,
  MAX_ROUTING_WORKER_ID_LENGTH,
} from '../compression/routing.js'
import { processingTasks } from './processing-store.js'
import {
  lockAndMergeProcessingRouting,
  validateSpecificProcessingRouting,
  type ProcessingRoutingMap,
} from './processing-admin-routing.js'
import { listProcessingOverview } from './processing-admin-metrics.js'
import {
  registerProcessingWorker,
  revokeProcessingWorker,
  validationError,
} from './processing-admin-workers.js'

const MAX_WORKER_NAME_LENGTH = 80
const MAX_TASK_NAME_LENGTH = 40
const MAX_WORKER_ID_LENGTH = 64
const MAX_TASKS = processingTasks.length

const routingRuleSchema = z
  .strictObject({
    mode: z.enum(['external-only', 'specific']),
    workerId: z.string().min(1).max(MAX_ROUTING_WORKER_ID_LENGTH).optional(),
  })
  .superRefine((rule, context) => {
    if (rule.mode === 'specific') {
      if (rule.workerId === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker required.' })
      } else if (rule.workerId === builtinRoutingId || rule.workerId === '00000000-0000-4000-8000-000000000002') {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'External worker required.' })
      }
    } else if (rule.workerId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker not allowed.' })
    }
  })

const routingBodySchema = z.strictObject({
  routing: z.record(z.string(), routingRuleSchema),
})

const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_WORKER_NAME_LENGTH),
  tasks: z
    .array(z.string().min(1).max(MAX_TASK_NAME_LENGTH))
    .min(1)
    .max(MAX_TASKS)
    .refine((tasks) => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
  trusted: z.literal(true),
})

const idSchema = z.string().min(1).max(MAX_WORKER_ID_LENGTH)
const emptySchema = z.strictObject({})

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) validationError()
  return result.data
}

function parseEmptyBody(value: unknown) {
  return parse(emptySchema, value === undefined ? {} : value)
}

function availableTasks() {
  return processingTasks.filter(
    (task) =>
      env.AI_ENABLED || (!task.startsWith('ai.') && !task.startsWith('people.')),
  )
}

function routingPatch(
  input: z.infer<typeof routingBodySchema>,
  allowed: ReadonlySet<string>,
): ProcessingRoutingMap {
  const entries = Object.entries(input.routing)
  if (!entries.every(([task]) => allowed.has(task))) validationError()
  return Object.fromEntries(entries)
}

export const processingAdminRouter = Router()

processingAdminRouter.use(privateResponse({ vary: ['Authorization'], nosniff: true }))

processingAdminRouter.get('/', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  res.json(await listProcessingOverview({ userId, tasks: availableTasks() }))
})

processingAdminRouter.post('/', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const input = parse(createWorkerSchema, req.body)
  const allowed = new Set<string>(availableTasks())
  if (!input.tasks.every((task) => allowed.has(task))) validationError()
  const result = await registerProcessingWorker({
    userId,
    name: input.name,
    tasks: input.tasks,
  })
  res.status(HTTP.CREATED).json({ token: result.token })
})

processingAdminRouter.patch('/routing', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const tasks = availableTasks()
  const input = parse(routingBodySchema, req.body)
  const patch = routingPatch(input, new Set<string>(tasks))
  await validateSpecificProcessingRouting({ userId, patch })
  const routing = await lockAndMergeProcessingRouting({ userId, patch, tasks })
  res.json({ routing })
})

processingAdminRouter.post('/:id/revoke', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const id = parse(idSchema, req.params.id)
  parseEmptyBody(req.body)
  await revokeProcessingWorker({ userId, id })
  res.status(HTTP.NO_CONTENT).end()
})

processingAdminRouter.use(() => {
  throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
})
