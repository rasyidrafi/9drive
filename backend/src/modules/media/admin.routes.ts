import { imageFormats, videoFormats } from './profile.js'
import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import type { AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { builtinStatus } from './auth.js'
import { leaseDigest, mediaGrants, mediaTasks, routingModes, type MediaTask } from './types.js'

const FRESH_MS = 45_000
const MAX_ATTEMPTS = 3
const JOB_LIMIT = 50

// External workers are media-only when their stored grants are valid media
// tasks and their format list has been initialized. An uninitialized NULL
// mediaFormats belongs to an AI row and must not be touched here.
const workerSelect = {
  id: true, name: true, status: true, grants: true, mediaFormats: true,
  mediaHeartbeatAt: true, mediaCapacity: true, maxConcurrency: true,
} satisfies Prisma.RegisteredWorkerSelect

const jobSelect = {
  id: true, task: true, status: true, fileId: true, attempt: true,
  workerId: true, errorCode: true, updatedAt: true,
  file: { select: { name: true } },
} satisfies Prisma.MediaJobSelect

const formatsByTask: Record<MediaTask, readonly string[]> = {
  'image.thumbnail': imageFormats,
  'video.thumbnail': videoFormats,
}

const emptySchema = z.strictObject({})
const policySchema = z.strictObject({
  imageEnabled: z.boolean().optional(),
  videoEnabled: z.boolean().optional(),
  imageRouting: z.enum(routingModes).optional(),
  videoRouting: z.enum(routingModes).optional(),
})
const createWorkerSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  tasks: z.array(z.enum(mediaTasks)).min(1).max(mediaTasks.length)
    .refine(tasks => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
  maxConcurrency: z.number().int().min(1).max(8),
})
const workerStatusSchema = z.strictObject({ status: z.enum(['paused', 'active', 'revoked']) })
const workerIdSchema = z.string().min(1).max(64)

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

function parseEmptyBody(value: unknown) {
  return parse(emptySchema, value === undefined ? {} : value)
}

function formatsFor(tasks: readonly MediaTask[]): string[] {
  const granted = new Set(tasks)
  return mediaTasks.flatMap(task => granted.has(task) ? [...formatsByTask[task]] : [])
}

function parseFormats(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function publicWorker(worker: Prisma.RegisteredWorkerGetPayload<{ select: typeof workerSelect }>) {
  const heartbeat = worker.mediaHeartbeatAt
  const online = worker.status === 'active' && heartbeat !== null && Date.now() - heartbeat.getTime() < FRESH_MS
  return {
    id: worker.id,
    name: worker.name,
    status: worker.status,
    online,
    grants: mediaGrants(worker.grants).map(task => ({ task })),
    lastSeenAt: heartbeat?.toISOString() ?? null,
    capacity: Math.min(worker.mediaCapacity, worker.maxConcurrency),
    formats: parseFormats(worker.mediaFormats),
  }
}

function publicJob(job: Prisma.MediaJobGetPayload<{ select: typeof jobSelect }>) {
  return {
    id: job.id,
    task: job.task,
    status: job.status,
    fileId: job.fileId,
    fileName: job.file.name,
    attempt: job.attempt,
    workerId: job.workerId,
    errorCode: job.errorCode,
    updatedAt: job.updatedAt.toISOString(),
  }
}

function workerNotFound() {
  return new HttpError(404, 'MEDIA_WORKER_NOT_FOUND', 'Worker not found.')
}

function workerConflict() {
  return new HttpError(409, 'MEDIA_WORKER_STATUS_CONFLICT', 'Worker cannot change to that status.')
}

export const adminRouter = Router()

adminRouter.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  res.set('X-Content-Type-Options', 'nosniff')
  res.set('Vary', 'Authorization')
  next()
})

adminRouter.get('/overview', async (req: AuthRequest, res) => {
  const userId = req.user!.id
  const [policyRow, workers, grouped, jobs] = await Promise.all([
    prisma.mediaPolicy.findUnique({ where: { userId } }),
    prisma.registeredWorker.findMany({ where: { userId, managedKey: null }, select: workerSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
    prisma.mediaJob.groupBy({ by: ['status'], where: { userId }, _count: { _all: true }, _sum: { outputBytes: true } }),
    prisma.mediaJob.findMany({ where: { userId }, select: jobSelect, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: JOB_LIMIT }),
  ])

  const policy = policyRow ?? {
    imageEnabled: true, videoEnabled: true,
    imageRouting: 'prefer-external', videoRouting: 'prefer-external',
    backfillActive: false,
  }
  const counts: Record<string, number> = {}
  let outputBytes = 0
  for (const row of grouped) {
    counts[row.status] = row._count._all
    outputBytes += row._sum.outputBytes ?? 0
  }
  const builtin = builtinStatus()
  res.json({
    policy: {
      imageEnabled: policy.imageEnabled,
      videoEnabled: policy.videoEnabled,
      imageRouting: policy.imageRouting,
      videoRouting: policy.videoRouting,
      backfillActive: policy.backfillActive,
    },
    builtin: {
      online: builtin.online,
      lastSeenAt: builtin.lastSeenAt,
      capacity: builtin.capacity,
      formats: builtin.formats,
    },
    workers: workers
      .filter(worker => worker.mediaFormats !== null && mediaGrants(worker.grants).length > 0)
      .map(publicWorker),
    counts,
    outputBytes,
    jobs: jobs.map(publicJob),
  })
})

adminRouter.patch('/policy', async (req: AuthRequest, res) => {
  const input = parse(policySchema, req.body)
  const userId = req.user!.id
  await prisma.mediaPolicy.upsert({
    where: { userId },
    create: { userId, ...input },
    update: input,
  })
  res.status(204).end()
})

adminRouter.post('/backfill', async (req: AuthRequest, res) => {
  parseEmptyBody(req.body)
  const userId = req.user!.id
  await prisma.mediaPolicy.upsert({
    where: { userId },
    create: { userId, backfillActive: true, backfillCursor: null },
    update: { backfillActive: true, backfillCursor: null },
  })
  res.status(204).end()
})

adminRouter.post('/retry', async (req: AuthRequest, res) => {
  parseEmptyBody(req.body)
  const userId = req.user!.id
  await prisma.mediaJob.updateMany({
    where: { userId, status: 'failed' },
    data: {
      status: 'queued', attempt: 0, availableAt: new Date(),
      workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null,
      outputKey: null, outputBytes: null,
    },
  })
  res.status(204).end()
})

adminRouter.post('/workers', async (req: AuthRequest, res) => {
  const input = parse(createWorkerSchema, req.body)
  const userId = req.user!.id
  const token = randomBytes(32).toString('base64url')
  const worker = await prisma.registeredWorker.create({
    data: {
      userId,
      name: input.name,
      grants: input.tasks.map(task => ({ task })),
      maxConcurrency: input.maxConcurrency,
      mediaCapacity: input.maxConcurrency,
      mediaFormats: formatsFor(input.tasks),
      status: 'active',
      managedKey: null,
      credentialHash: leaseDigest(token),
    },
    select: { id: true, name: true },
  })
  res.status(201).json({ worker, token })
})

adminRouter.patch('/workers/:id', async (req: AuthRequest, res) => {
  const id = parse(workerIdSchema, req.params.id)
  const input = parse(workerStatusSchema, req.body)
  const userId = req.user!.id
  await workerTransaction(async tx => {
    // Hold the worker row lock across the status change and lease release, in
    // the same order as claim, input and result handlers.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
    `
    if (locked.length === 0) throw workerNotFound()
    const worker = await tx.registeredWorker.findFirst({
      where: { id, userId, managedKey: null },
      select: { id: true, status: true, grants: true, mediaFormats: true },
    })
    if (!worker || worker.mediaFormats === null || mediaGrants(worker.grants).length === 0) throw workerNotFound()
    if (worker.status === input.status && input.status === 'active') return
    if (worker.status !== input.status && (worker.status === 'revoked' || (worker.status === 'pending' && input.status !== 'revoked'))) {
      throw workerConflict()
    }

    await tx.registeredWorker.update({
      where: { id: worker.id },
      data: {
        ...(worker.status !== input.status ? { status: input.status } : {}),
        ...(input.status !== 'active' ? { mediaHeartbeatAt: null, mediaOnlineSince: null } : {}),
        ...(input.status === 'revoked' ? { credentialHash: null } : {}),
      },
    })
    if (input.status === 'active') return

    const now = new Date()
    const leased = { userId, workerId: worker.id, status: 'leased' }
    await tx.mediaJob.updateMany({
      where: { ...leased, attempt: { lt: MAX_ATTEMPTS } },
      data: {
        status: 'queued', availableAt: now, workerId: null,
        leaseHash: null, leaseExpiresAt: null, errorCode: null,
      },
    })
    await tx.mediaJob.updateMany({
      where: { ...leased, attempt: { gte: MAX_ATTEMPTS } },
      data: {
        status: 'failed', availableAt: now, workerId: null,
        leaseHash: null, leaseExpiresAt: null,
        errorCode: input.status === 'paused' ? 'WORKER_PAUSED' : 'WORKER_REVOKED',
      },
    })
  })
  res.status(204).end()
})

adminRouter.use((_req, _res, next) => {
  next(new HttpError(404, 'NOT_FOUND', 'Resource not found.'))
})
