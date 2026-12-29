import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAdmin,
  requireAuth,
} from '../../middleware/auth.middleware.js'
import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mergeOwnerPolicy } from '../workers/policy.js'
import { approvedGrantsSchema } from './enrollment.js'
import {
  MAX_ROUTING_WORKER_ID_LENGTH,
  mergeRoutingRecord,
  parseRouting,
  resolveRouting,
  routingModes,
  type ResolvedRouting,
  type RoutingMap,
  type RoutingRule,
} from './routing.js'
import { tasks, type Task } from './tasks.js'

const routingRuleSchema = z
  .strictObject({
    mode: z.enum(routingModes),
    workerId: z.string().min(1).max(MAX_ROUTING_WORKER_ID_LENGTH).optional(),
  })
  .superRefine((rule, context) => {
    if (rule.mode === 'specific' && rule.workerId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker required.' })
    } else if (rule.mode !== 'specific' && rule.workerId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Worker not allowed.' })
    }
  })

const routingShape: Record<string, z.ZodOptional<typeof routingRuleSchema>> = Object.fromEntries(
  tasks.map((task) => [task, routingRuleSchema.optional()]),
)

const routingBodySchema = z.strictObject({
  routing: z.strictObject(routingShape),
})

const workerSelect = {
  id: true,
  userId: true,
  status: true,
  grants: true,
  managedKey: true,
  compressionGrants: true,
  processingGrants: true,
} as const

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
  }
  return result.data
}

function validationError(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
}

function publicRouting(routing: ResolvedRouting) {
  return { routing, tasks: [...tasks] }
}

function supportedTasks(row: { userId: string; status: string; managedKey: string | null; grants: unknown; compressionGrants: unknown; processingGrants: unknown }, userId: string) {
  if (row.userId !== userId || row.status !== 'active' || row.compressionGrants != null || row.processingGrants != null) return undefined
  if (row.managedKey !== null) return undefined
  const grants = approvedGrantsSchema.safeParse(row.grants)
  return grants.success ? new Set(grants.data.map(grant => grant.task)) : undefined
}

async function validateSpecificRouting(userId: string, patch: RoutingMap): Promise<void> {
  const specific = Object.entries(patch).filter(
    (entry): entry is [Task, RoutingRule & { mode: 'specific'; workerId: string }] =>
      entry[1].mode === 'specific' && entry[1].workerId !== undefined,
  )
  if (specific.length === 0) return
  const ids = [...new Set(specific.map(([, rule]) => rule.workerId))]
  const rows = await prisma.registeredWorker.findMany({
    where: { userId, id: { in: ids }, status: 'active', managedKey: null },
    select: workerSelect,
  })
  const supported = new Map<string, Set<string>>()
  for (const row of rows) {
    const supportedByWorker = supportedTasks(row, userId)
    if (supportedByWorker) supported.set(row.id, supportedByWorker)
  }
  for (const [task, rule] of specific) {
    if (!supported.get(rule.workerId)?.has(task)) validationError()
  }
}

export const aiRoutingRouter = Router()
export const routingRouter = aiRoutingRouter
aiRoutingRouter.use(privateResponse(), requireAuth, requireAdmin)

aiRoutingRouter.get('/', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const row = await prisma.workerPolicy.findUnique({
    where: { userId },
    select: { routing: true },
  })
  res.json(publicRouting(resolveRouting(parseRouting(row?.routing))))
})

aiRoutingRouter.patch('/', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const input = parse(routingBodySchema, req.body)
  const patch = input.routing as RoutingMap
  await validateSpecificRouting(userId, patch)
  const routing = await mergeOwnerPolicy(userId, stored => mergeRoutingRecord({ stored, patch }))
  res.json(publicRouting(routing))
})
