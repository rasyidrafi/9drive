import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requireAdmin, requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { listWorkers, manage, register } from './auth.js'
import { queueManual } from './queue.js'
import { compressionTasks } from './policy.js'
import { decide } from './publication.js'

const PAGE_SIZE = 50
const MAX_MIB = 2_147_483_647
const compressionStatuses = [
  'queued', 'waiting', 'leased', 'validating', 'review', 'completed',
  'skipped', 'discarded', 'expired', 'failed',
] as const

const policySchema = z.strictObject({
  automatic: z.boolean(),
  imageMiB: z.number().int().min(1).max(MAX_MIB),
  videoMiB: z.number().int().min(1).max(MAX_MIB),
  mode: z.enum(['review', 'replace']),
})

const listQuerySchema = z.strictObject({
  cursor: z.string().min(1).max(1024).optional(),
  status: z.enum(compressionStatuses).optional(),
})

const queueSchema = z.strictObject({
  fileIds: z.array(z.string().min(1).max(64)).max(1000),
  folderIds: z.array(z.string().min(1).max(64)).max(1000),
  expectedMode: z.enum(['review', 'replace']),
})

const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  tasks: z.array(z.enum(compressionTasks)).min(1).max(compressionTasks.length)
    .refine(tasks => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
})

const emptySchema = z.strictObject({})
const idSchema = z.string().min(1).max(64)

const jobSelect = {
  id: true,
  fileId: true,
  task: true,
  status: true,
  mimeType: true,
  outputMime: true,
  originalBytes: true,
  outputBytes: true,
  expiresAt: true,
  errorCode: true,
  createdAt: true,
  file: { select: { name: true } },
} satisfies Prisma.CompressionJobSelect

type JobRow = Prisma.CompressionJobGetPayload<{ select: typeof jobSelect }>

type Policy = { automatic: boolean; imageMiB: number; videoMiB: number; mode: string }
type WorkerView = { id: string; name: string; tasks: string[]; online: boolean; paused: boolean }

type AdminDeps = {
  listWorkers: (userId: string) => Promise<WorkerView[]>
  register: (userId: string, name: string, tasks: string[]) => Promise<{ token: string }>
  manage: (userId: string, id: string, action: 'pause' | 'resume' | 'revoke') => Promise<unknown>
  queueManual: (userId: string, fileIds: string[], folderIds: string[], expectedMode: 'review' | 'replace') => Promise<{ queued: number; skipped: number }>
  decide: (userId: string, id: string, action: 'replace' | 'discard' | 'retry') => Promise<void>
}

const defaultDeps: AdminDeps = { listWorkers, register, manage, queueManual, decide }

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

function parseEmptyBody(value: unknown) {
  return parse(emptySchema, value === undefined ? {} : value)
}

function defaultPolicy(): Policy & { mode: 'review' | 'replace' } {
  return { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }
}

function publicPolicy(row: Policy | null): Policy & { mode: 'review' | 'replace' } {
  if (!row) return defaultPolicy()
  return {
    automatic: row.automatic,
    imageMiB: row.imageMiB,
    videoMiB: row.videoMiB,
    mode: row.mode === 'replace' ? 'replace' : 'review',
  }
}

function publicJob(job: JobRow) {
  return {
    id: job.id,
    fileId: job.fileId,
    name: job.file.name,
    task: job.task,
    status: job.status,
    mimeType: job.mimeType,
    outputMime: job.outputMime ?? null,
    originalBytes: String(job.originalBytes),
    outputBytes: job.outputBytes == null ? null : String(job.outputBytes),
    expiresAt: job.expiresAt ? job.expiresAt.toISOString() : null,
    errorCode: job.errorCode ?? null,
    createdAt: job.createdAt.toISOString(),
  }
}

type JobCursor = { createdAt: Date; id: string }

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ v: 1, c: row.createdAt.toISOString(), i: row.id }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): JobCursor {
  try {
    const payload: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (typeof payload !== 'object' || payload === null) throw new Error('bad cursor')
    const { v, c, i } = payload as { v?: unknown; c?: unknown; i?: unknown }
    if (v !== 1 || typeof c !== 'string' || typeof i !== 'string' || !i) throw new Error('bad cursor')
    const createdAt = new Date(c)
    if (!Number.isFinite(createdAt.getTime())) throw new Error('bad cursor')
    return { createdAt, id: i }
  } catch {
    throw new HttpError(400, 'INVALID_CURSOR', 'Invalid cursor.')
  }
}

function handle(run: (req: AuthRequest, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => {
    run(req as AuthRequest, res).catch(next)
  }
}

const requireActiveOwner: RequestHandler = (req: Request, res: Response, next: NextFunction) => {
  void (async () => {
    try {
      const userId = (req as AuthRequest).user?.id
      const user = userId ? await prisma.user.findUnique({ where: { id: userId }, select: { status: true } }) : null
      if (!user || user.status !== 'active') {
        res.status(403).json({ code: 'OWNER_INACTIVE', message: 'Active account required.' })
        return
      }
      next()
    } catch (error) {
      next(error)
    }
  })()
}

export function createCompressionRouter(overrides: Partial<AdminDeps> = {}): Router {
  const deps: AdminDeps = { ...defaultDeps, ...overrides }
  const router = Router()

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Vary', 'Authorization')
    next()
  })
  router.use(requireAuth)

  router.get('/', requireActiveOwner, handle(async (req, res) => {
    const userId = req.user!.id
    const query = parse(listQuerySchema, req.query)
    // Waiting is an availability projection, not a durable job transition:
    // a new heartbeat immediately makes the existing queued row claimable.
    const workers = await deps.listWorkers(userId)
    const available = new Set(workers.filter(w => w.online && !w.paused).flatMap(w => w.tasks))
    const cursor = query.cursor ? decodeCursor(query.cursor) : null
    const where: Prisma.CompressionJobWhereInput = {
      userId,
      file: { userId },
      ...(query.status === 'waiting' || query.status === 'queued' ? {
        status: 'queued', task: { in: compressionTasks.filter(task => available.has(task) === (query.status === 'queued')) },
      } : query.status ? { status: query.status } : {}),
      ...(cursor ? {
        OR: [
          { createdAt: { lt: cursor.createdAt } },
          { createdAt: cursor.createdAt, id: { lt: cursor.id } },
        ],
      } : {}),
    }

    const [policyRow, rows, savings] = await Promise.all([
      prisma.compressionPolicy.findUnique({
        where: { userId },
        select: { automatic: true, imageMiB: true, videoMiB: true, mode: true },
      }),
      prisma.compressionJob.findMany({
        where,
        select: jobSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE_SIZE + 1,
      }),
      prisma.compressionJob.aggregate({
        where: { userId, status: 'completed', outputBytes: { not: null }, file: { userId } },
        _sum: { originalBytes: true, outputBytes: true },
      }),
    ])

    const page = rows.slice(0, PAGE_SIZE)
    const nextCursor = rows.length > PAGE_SIZE && page.length > 0 ? encodeCursor(page[page.length - 1]) : null
    const originalBytes = savings._sum.originalBytes ?? 0n
    const outputBytes = savings._sum.outputBytes ?? 0n
    const savedBytes = originalBytes > outputBytes ? originalBytes - outputBytes : 0n

    res.json({
      policy: publicPolicy(policyRow),
      workers: workers.map(worker => ({
        id: worker.id,
        name: worker.name,
        tasks: [...worker.tasks],
        online: Boolean(worker.online),
        paused: Boolean(worker.paused),
      })),
      jobs: page.map(row => publicJob(row.status === 'queued' && !available.has(row.task) ? { ...row, status: 'waiting' } : row)),
      nextCursor,
      savedBytes: savedBytes.toString(),
    })
  }))

  router.patch('/policy', requireActiveOwner, handle(async (req, res) => {
    const userId = req.user!.id
    const input = parse(policySchema, req.body)
    const saved = await prisma.compressionPolicy.upsert({
      where: { userId },
      create: { userId, ...input },
      update: input,
      select: { automatic: true, imageMiB: true, videoMiB: true, mode: true },
    })
    res.json({ policy: publicPolicy(saved) })
  }))

  router.post('/jobs', requireActiveOwner, handle(async (req, res) => {
    const userId = req.user!.id
    const input = parse(queueSchema, req.body)
    const result = await deps.queueManual(userId, input.fileIds, input.folderIds, input.expectedMode)
    res.json({ queued: result.queued, skipped: result.skipped })
  }))

  for (const action of ['replace', 'discard', 'retry'] as const) {
    router.post(`/jobs/:id/${action}`, requireActiveOwner, handle(async (req, res) => {
      const userId = req.user!.id
      const id = parse(idSchema, req.params.id)
      parseEmptyBody(req.body)
      await deps.decide(userId, id, action)
      res.status(204).end()
    }))
  }

  router.post('/workers', requireAdmin, handle(async (req, res) => {
    const userId = req.user!.id
    const input = parse(createWorkerSchema, req.body)
    const result = await deps.register(userId, input.name, input.tasks)
    res.status(201).json({ token: result.token })
  }))

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    router.post(`/workers/:id/${action}`, requireAdmin, handle(async (req, res) => {
      const userId = req.user!.id
      const id = parse(idSchema, req.params.id)
      parseEmptyBody(req.body)
      await deps.manage(userId, id, action)
      res.status(204).end()
    }))
  }

  router.use((_req, _res, next) => {
    next(new HttpError(404, 'NOT_FOUND', 'Resource not found.'))
  })

  return router
}

export const compressionRouter = createCompressionRouter()
