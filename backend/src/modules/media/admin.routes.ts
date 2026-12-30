import { privateResponse } from '../../middleware/private-response.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { imageFormats, videoFormats } from './profile.js'
import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { MEDIA_HEARTBEAT_FRESH_MS } from './auth.js'
import { leaseDigest, mediaGrants, mediaTasks, routingModes, type MediaTask } from './types.js'
import { faceThumbnailsEnabled, generateMissingFaces } from './people-thumbnails.js'

const MAX_ATTEMPTS = 3
const JOB_LIMIT = 50
// WHY: History pages use the shared frontend pager size.
const HISTORY_PAGE_SIZE = 40
// WHY: Face crops page smaller than job history; the list shows newest first.
const FACE_THUMBNAILS_PAGE_SIZE = 20
const mediaJobStatuses = ['queued', 'leased', 'completed', 'failed', 'superseded'] as const
const MAX_WORKER_NAME_LENGTH = 80
const MAX_WORKER_CONCURRENCY = 8
const MAX_WORKER_ID_LENGTH = 64
const WORKER_TOKEN_BYTES = 32

// WHY: An uninitialized mediaFormats field belongs to an AI row, not a media worker.
const workerSelect = {
  id: true, name: true, status: true, grants: true, mediaFormats: true,
  mediaHeartbeatAt: true, mediaCapacity: true, maxConcurrency: true,
} satisfies Prisma.RegisteredWorkerSelect

const jobSelect = {
  id: true, task: true, status: true, fileId: true, attempt: true,
  workerId: true, errorCode: true, updatedAt: true,
  file: { select: { name: true } },
} satisfies Prisma.MediaJobSelect

const emptySchema = z.strictObject({})
const routeSchema = z.union([z.enum(routingModes), z.string().startsWith('worker:').refine(value =>
  z.string().uuid().safeParse(value.slice('worker:'.length)).success)])
const policySchema = z.strictObject({
  imageEnabled: z.boolean().optional(),
  videoEnabled: z.boolean().optional(),
  imageRouting: routeSchema.optional(),
  videoRouting: routeSchema.optional(),
})
const createWorkerSchema = z.strictObject({
  trusted: z.literal(true),
  name: z.string().trim().min(1).max(MAX_WORKER_NAME_LENGTH),
  tasks: z.array(z.enum(mediaTasks)).min(1).max(mediaTasks.length)
    .refine(tasks => new Set(tasks).size === tasks.length, { message: 'Duplicate task.' }),
  maxConcurrency: z.number().int().min(1).max(MAX_WORKER_CONCURRENCY),
})
const workerStatusSchema = z.strictObject({ status: z.enum(['paused', 'active', 'revoked']) })
const jobsQuerySchema = z.strictObject({
  page: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).optional(),
  status: z.enum(mediaJobStatuses).optional(),
  task: z.enum(mediaTasks).optional(),
})
const faceThumbnailsQuerySchema = z.strictObject({
  page: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).optional(),
})
const workerIdSchema = z.string().min(1).max(MAX_WORKER_ID_LENGTH)

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid request.')
  return result.data
}

function parseEmptyBody(value: unknown) {
  return parse(emptySchema, value === undefined ? {} : value)
}

function formatsFor(tasks: readonly MediaTask[]): string[] {
  return [
    ...(tasks.includes('image.thumbnail') ? imageFormats : []),
    ...(tasks.includes('video.thumbnail') ? videoFormats : []),
  ]
}

function parseFormats(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function publicWorker(worker: Prisma.RegisteredWorkerGetPayload<{ select: typeof workerSelect }>) {
  const heartbeat = worker.mediaHeartbeatAt
  return {
    id: worker.id,
    name: worker.name,
    status: worker.status,
    online: worker.status === 'active' && heartbeat !== null && Date.now() - heartbeat.getTime() < MEDIA_HEARTBEAT_FRESH_MS,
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
  return new HttpError(HTTP.NOT_FOUND, 'MEDIA_WORKER_NOT_FOUND', 'Worker not found.')
}

function workerConflict() {
  return new HttpError(HTTP.CONFLICT, 'MEDIA_WORKER_STATUS_CONFLICT', 'Worker cannot change to that status.')
}

export const adminRouter = Router()
export const ownerMediaRouter = Router()

adminRouter.use(privateResponse({ vary: ['Authorization'], nosniff: true }))
ownerMediaRouter.use(privateResponse({ vary: ['Authorization'], nosniff: true }))

ownerMediaRouter.get('/overview', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const [policyRow, workers, grouped, jobs, bytes, facesEnabled] = await Promise.all([
    prisma.mediaPolicy.findUnique({ where: { userId } }),
    prisma.registeredWorker.findMany({ where: { userId, managedKey: null }, select: workerSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
    prisma.mediaJob.groupBy({ by: ['status'], where: { userId }, _count: { _all: true }, _sum: { outputBytes: true } }),
    prisma.mediaJob.findMany({ where: { userId }, select: jobSelect, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: JOB_LIMIT }),
    prisma.$queryRaw<Array<{ images: string; videos: string; faces: string }>>`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN task = 'image.thumbnail' THEN outputBytes ELSE 0 END), 0) AS CHAR) AS images,
        CAST(COALESCE(SUM(CASE WHEN task = 'video.thumbnail' THEN outputBytes ELSE 0 END), 0) AS CHAR) AS videos,
        (SELECT CAST(COALESCE(SUM(size_bytes), 0) AS CHAR) FROM ai_people_thumbnails WHERE user_id = ${userId}) AS faces
      FROM media_jobs WHERE userId = ${userId}
    `,
    faceThumbnailsEnabled(userId),
  ])

  const policy = policyRow ?? {
    imageEnabled: true, videoEnabled: true,
    imageRouting: 'external-only', videoRouting: 'external-only',
    backfillActive: false,
  }
  const counts: Record<string, number> = {}
  let outputBytes = 0
  for (const row of grouped) {
    counts[row.status] = row._count._all
    outputBytes += row._sum.outputBytes ?? 0
  }
  const { images, videos, faces } = bytes[0]
  res.json({
    policy: {
      imageEnabled: policy.imageEnabled,
      videoEnabled: policy.videoEnabled,
      imageRouting: policy.imageRouting,
      videoRouting: policy.videoRouting,
      backfillActive: policy.backfillActive,
    },
    workers: workers
      .filter(worker => worker.mediaFormats !== null && mediaGrants(worker.grants).length > 0)
      .map(publicWorker),
    counts,
    outputBytes,
    thumbnailBytes: { images, videos, faces, total: (BigInt(images) + BigInt(videos) + BigInt(faces)).toString() },
    faceThumbnailsEnabled: facesEnabled,
    jobs: jobs.map(publicJob),
  })
})

ownerMediaRouter.get('/jobs', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const query = parse(jobsQuerySchema, req.query)
  const where = {
    userId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.task ? { task: query.task } : {}),
  }
  const total = await prisma.mediaJob.count({ where })
  const page = Math.min(query.page ?? 1, Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE)))
  const [grouped, jobs] = await Promise.all([
    prisma.mediaJob.groupBy({ by: ['status'], where: { userId }, _count: { _all: true } }),
    prisma.mediaJob.findMany({
      where,
      select: jobSelect,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * HISTORY_PAGE_SIZE,
      take: HISTORY_PAGE_SIZE,
    }),
  ])
  const counts: Record<string, number> = {}
  for (const row of grouped) counts[row.status] = row._count._all
  res.json({ jobs: jobs.map(publicJob), total, page, counts })
})

type FaceThumbnailRow = {
  faceId: string
  fileId: string
  fileName: string
  personName: string | null
  sizeBytes: number | string
  completedAt: Date
}

ownerMediaRouter.get('/face-thumbnails', async (req: AuthRequest, res) => {
  const userId = authenticatedUser(req).id
  const query = parse(faceThumbnailsQuerySchema, req.query)
  const totals = await prisma.$queryRaw<Array<{ total: number | bigint }>>`
    SELECT COUNT(*) AS total FROM ai_people_thumbnails WHERE user_id = ${userId}`
  const total = Number(totals[0]?.total ?? 0)
  const page = Math.min(query.page ?? 1, Math.max(1, Math.ceil(total / FACE_THUMBNAILS_PAGE_SIZE)))
  const rows = await prisma.$queryRaw<FaceThumbnailRow[]>`
    SELECT t.face_id AS "faceId", f.file_id AS "fileId", fi.name AS "fileName",
      pi.name AS "personName", t.size_bytes AS "sizeBytes", r.completed_at AS "completedAt"
    FROM ai_people_thumbnails t
    JOIN ai_people_faces f ON f.user_id = t.user_id AND f.profile_id = t.profile_id AND f.id = t.face_id
    JOIN ai_people_sources s ON s.result_id = f.result_id AND s.user_id = f.user_id
      AND s.profile_id = f.profile_id AND s.file_id = f.file_id
    JOIN ai_results r ON r.user_id = s.user_id AND r.profile_id = s.profile_id
      AND r.id = s.result_id AND r.file_id = s.file_id AND r.completed_at = s.version
    LEFT JOIN ai_clusters c ON c.user_id = f.user_id AND c.profile_id = f.profile_id AND c.id = f.cluster_id
    LEFT JOIN people_identities pi ON pi.user_id = c.user_id AND pi.id = c.identity_id
    JOIN files fi ON fi.id = f.file_id
    WHERE t.user_id = ${userId}
    ORDER BY r.completed_at DESC
    LIMIT ${FACE_THUMBNAILS_PAGE_SIZE} OFFSET ${(page - 1) * FACE_THUMBNAILS_PAGE_SIZE}`
  res.json({
    total,
    page,
    thumbnails: rows.map(row => ({
      faceId: row.faceId,
      fileId: row.fileId,
      fileName: row.fileName,
      personName: row.personName,
      sizeBytes: String(row.sizeBytes),
      completedAt: row.completedAt instanceof Date ? row.completedAt.toISOString() : String(row.completedAt),
    })),
  })
})

async function verifyTarget(userId: string, { task, route }: { task: MediaTask; route?: string }) {
  if (!route?.startsWith('worker:')) return
  const id = route.slice('worker:'.length)
  const row = await prisma.registeredWorker.findFirst({
    where: { userId, id, managedKey: null, status: { in: ['active', 'paused'] } },
    select: { grants: true, mediaFormats: true },
  })
  if (!row || row.mediaFormats === null || !mediaGrants(row.grants).includes(task)) throw workerNotFound()
}

ownerMediaRouter.patch('/policy', async (req: AuthRequest, res) => {
  const input = parse(policySchema, req.body)
  const userId = authenticatedUser(req).id
  await verifyTarget(userId, { task: 'image.thumbnail', route: input.imageRouting })
  await verifyTarget(userId, { task: 'video.thumbnail', route: input.videoRouting })
  await prisma.mediaPolicy.upsert({
    where: { userId },
    create: { userId, ...input },
    update: input,
  })
  res.status(HTTP.NO_CONTENT).end()
})

adminRouter.post('/backfill', async (req: AuthRequest, res) => {
  parseEmptyBody(req.body)
  const userId = authenticatedUser(req).id
  await prisma.mediaPolicy.upsert({
    where: { userId },
    create: { userId, backfillActive: true, backfillCursor: null },
    update: { backfillActive: true, backfillCursor: null },
  })
  await generateMissingFaces(userId)
  res.status(HTTP.NO_CONTENT).end()
})

adminRouter.post('/retry', async (req: AuthRequest, res) => {
  const { jobId } = parse(z.strictObject({ jobId: z.uuid().optional() }), req.body ?? {})
  const userId = authenticatedUser(req).id
  const changed = await prisma.mediaJob.updateMany({
    where: jobId === undefined ? { userId, status: 'failed' } : { userId, id: jobId, status: { in: ['failed', 'completed'] } },
    data: {
      status: 'queued', attempt: 0, availableAt: new Date(), queuedAt: new Date(), startedAt: null,
      processingFinishedAt: null, completedAt: null, progressPercent: null, etaAt: null,
      workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null,
      outputKey: null, outputBytes: null,
    },
  })
  if (jobId !== undefined && !changed.count) throw new HttpError(HTTP.CONFLICT, 'MEDIA_JOB_STALE', 'Refresh thumbnail jobs and try again.')
  res.status(HTTP.NO_CONTENT).end()
})

ownerMediaRouter.post('/workers', async (req: AuthRequest, res) => {
  const input = parse(createWorkerSchema, req.body)
  const userId = authenticatedUser(req).id
  const token = randomBytes(WORKER_TOKEN_BYTES).toString('base64url')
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
  res.status(HTTP.CREATED).json({ worker, token })
})

async function lockMediaWorker(tx: Prisma.TransactionClient, { id, userId }: { id: string; userId: string }) {
  // WHY: Hold the worker row lock across the status change and lease release, matching claim/input/result lock order.
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM workers WHERE id = ${id} AND user_id = ${userId} FOR UPDATE
  `
  if (locked.length === 0) throw workerNotFound()
  const worker = await tx.registeredWorker.findFirst({
    where: { id, userId, managedKey: null },
    select: { id: true, status: true, grants: true, mediaFormats: true },
  })
  if (!worker || worker.mediaFormats === null || mediaGrants(worker.grants).length === 0) throw workerNotFound()
  return worker
}

type WorkerStatus = z.infer<typeof workerStatusSchema>['status']

function assertStatusTransition(current: string, next: WorkerStatus): void {
  if (current === next) return
  if (current === 'revoked' || (current === 'pending' && next !== 'revoked')) throw workerConflict()
}

async function releaseWorkerLeases(
  tx: Prisma.TransactionClient,
  { userId, workerId, status }: { userId: string; workerId: string; status: Exclude<WorkerStatus, 'active'> },
): Promise<void> {
  const leased = { userId, workerId, status: 'leased' }
  const released = { availableAt: new Date(), workerId: null, leaseHash: null, leaseExpiresAt: null }
  await tx.mediaJob.updateMany({
    where: { ...leased, attempt: { lt: MAX_ATTEMPTS } },
    data: { ...released, status: 'queued', errorCode: null },
  })
  await tx.mediaJob.updateMany({
    where: { ...leased, attempt: { gte: MAX_ATTEMPTS } },
    data: { ...released, status: 'failed', errorCode: status === 'paused' ? 'WORKER_PAUSED' : 'WORKER_REVOKED' },
  })
}

ownerMediaRouter.patch('/workers/:id', async (req: AuthRequest, res) => {
  const id = parse(workerIdSchema, req.params.id)
  const { status } = parse(workerStatusSchema, req.body)
  const userId = authenticatedUser(req).id
  await workerTransaction(async tx => {
    const worker = await lockMediaWorker(tx, { id, userId })
    assertStatusTransition(worker.status, status)
    if (worker.status === status && status === 'active') return
    await tx.registeredWorker.update({
      where: { id: worker.id },
      data: {
        ...(worker.status !== status ? { status } : {}),
        ...(status !== 'active' ? { mediaHeartbeatAt: null, mediaOnlineSince: null } : {}),
        ...(status === 'revoked' ? { credentialHash: null } : {}),
      },
    })
    if (status !== 'active') await releaseWorkerLeases(tx, { userId, workerId: worker.id, status })
  })
  res.status(HTTP.NO_CONTENT).end()
})

ownerMediaRouter.use(() => {
  throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
})

adminRouter.use(ownerMediaRouter)
