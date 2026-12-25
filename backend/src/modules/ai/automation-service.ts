import { Prisma } from '@prisma/client'
import { isVideo, mediaAllowsTask, videoFaceEnabled } from './media-task-policy.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { defaultPolicy, grantApplies, policyChanges, taskSettingsSchema, type Policy } from './automation-policy.js'
import { loadCurrentTaxonomy } from './taxonomy/repository.js'
import { queueProfile } from './tasks.js'
import { delayAiForFiles } from './compression.js'

type Tx = Prisma.TransactionClient
const FILE_BATCH = 64
export const AUTOMATION_OWNER_BATCH = 12

async function write<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (error) {
      if (attempt >= 3 || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          !(error.code === 'P2034' || (error.code === 'P2010' && String(error.meta?.code) === '1213'))) throw error
    }
  }
}

async function activeAdmin(tx: Tx, userId: string) {
  const [owner] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId} AND status = 'active' AND role = 'admin' FOR SHARE
  `
  return Boolean(owner)
}

async function lockPolicy(tx: Tx, userId: string) {
  // Serialize changes with each other and with the upload reconciler; uploads
  // themselves have no lock/dependency on this policy row.
  const [row] = await tx.$queryRaw<{ userId: string }[]>`
    SELECT user_id AS userId FROM ai_automation_policies WHERE user_id = ${userId} FOR UPDATE
  `
  return row && tx.aiAutomationPolicy.findUniqueOrThrow({ where: { userId } })
}

function visiblePolicy(row: { consent: boolean; faceConsent: boolean; videoFaceConsent: boolean; tasks: Prisma.JsonValue }): Policy {
  return { consent: row.consent, faceConsent: row.faceConsent, videoFaceConsent: row.videoFaceConsent, tasks: taskSettingsSchema.parse(row.tasks) }
}

export async function readPolicy(userId: string) {
  const row = await prisma.aiAutomationPolicy.findUnique({ where: { userId } })
  return { ...(row ? visiblePolicy(row) : defaultPolicy()), videoFaceEnabled: videoFaceEnabled() }
}

export function replacePolicy(userId: string, policy: Policy) {
  return write(async tx => {
    if (!await activeAdmin(tx, userId)) throw new HttpError(403, 'ADMIN_REQUIRED', 'Administrator access required.')
    await tx.aiAutomationPolicy.createMany({ data: [{ userId, ...defaultPolicy() }], skipDuplicates: true })
    const current = await lockPolicy(tx, userId)
    const { stopped, changed, started } = policyChanges(visiblePolicy(current), policy)

    let videoFaceEffectiveAfter = policy.videoFaceConsent ? current.videoFaceEffectiveAfter : null
    if (policy.videoFaceConsent && !videoFaceEnabled()) throw new HttpError(400, 'VIDEO_FACE_DISABLED', 'Video face analysis is disabled.')
    if (policy.videoFaceConsent && !current.videoFaceConsent) {
      const [{ ts }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
      videoFaceEffectiveAfter = ts
    }
    if (current.videoFaceConsent && (!policy.videoFaceConsent || stopped.includes('face.analysis'))) {
      // Unlike image leases, video leases must become unusable immediately.
      await tx.aiJob.updateMany({
        where: { userId, automatic: true, videoFaceConsent: true, status: { in: ['queued', 'leased'] } },
        data: { status: 'cancelled', automaticRevoked: true, videoFaceConsent: false, workerId: null,
          leaseHash: null, leaseExpiresAt: null, frameDigests: Prisma.DbNull, errorCode: 'AUTOMATION_DISABLED' },
      })
    }

    if (stopped.length) {
      // Delete permission for unscheduled backlog of the revoked tasks. Keep
      // completed results and manual jobs; an ongoing lease may finish but must
      // not requeue. Update both statuses in one statement to avoid a release
      // racing between separate queued/leased writes.
      await tx.aiAutomationGrant.deleteMany({ where: { userId, task: { in: stopped } } })
      await tx.$executeRaw(Prisma.sql`
        UPDATE ai_jobs
        SET automatic_revoked = true,
            error_code = CASE WHEN status = 'queued' THEN 'AUTOMATION_DISABLED' ELSE error_code END,
            status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
            updated_at = UTC_TIMESTAMP(3)
        WHERE user_id = ${userId} AND automatic = true AND status IN ('queued', 'leased')
          AND task IN (${Prisma.join(stopped)})
      `)
    }
    if (changed.length || started.length) {
      const [{ ts }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
      if (changed.length) await tx.aiAutomationGrant.updateMany({
        where: { userId, task: { in: changed }, effectiveUntil: null }, data: { effectiveUntil: ts },
      })
      if (started.length) await tx.aiAutomationGrant.createMany({
        data: started.map(grant => ({ userId, ...grant, effectiveAfter: ts })),
      })
    }
    await tx.aiAutomationPolicy.update({ where: { userId }, data: { ...policy, videoFaceEffectiveAfter } })
    return { ...policy, videoFaceEnabled: videoFaceEnabled() }
  })
}

export function listAutomationOwners(after?: string) {
  return prisma.aiAutomationPolicy.findMany({
    where: {
      consent: true, grants: { some: {} }, user: { status: 'active', role: 'admin' },
      ...(after ? { userId: { gt: after } } : {}),
    },
    select: { userId: true }, orderBy: { userId: 'asc' }, take: AUTOMATION_OWNER_BATCH,
  })
}

export function reconcileUploads(userId: string) {
  return write(async tx => {
    if (!await activeAdmin(tx, userId)) return { queued: 0, more: false }
    const policy = await lockPolicy(tx, userId)
    if (!policy?.consent) return { queued: 0, more: false }
    const start = await tx.aiAutomationGrant.findFirst({
      where: { userId }, orderBy: { effectiveAfter: 'asc' }, select: { effectiveAfter: true },
    })
    if (!start) return { queued: 0, more: false }

    // Never advance a high-water timestamp: an upload can commit out of order.
    // Track handling per file, atomically with the job insert, even when a
    // pre-existing manual job or a tombstone already covers the identity.
    const files = await tx.$queryRaw<{ id: string; mimeType: string; uploadedAt: Date }[]>`
      SELECT id, mime_type AS mimeType, uploaded_at AS uploadedAt FROM files
      WHERE user_id = ${userId} AND status = 'active' AND ai_automation_processed_at IS NULL
        AND uploaded_at > ${start.effectiveAfter}
      ORDER BY uploaded_at, id LIMIT ${FILE_BATCH} FOR UPDATE SKIP LOCKED
    `
    if (files.length === 0) return { queued: 0, more: false }
    const grants = await tx.aiAutomationGrant.findMany({
      where: {
        userId, effectiveAfter: { lt: files[files.length - 1].uploadedAt },
        OR: [{ effectiveUntil: null }, { effectiveUntil: { gte: files[0].uploadedAt } }],
      },
      select: { task: true, modelId: true, modelRevision: true, effectiveAfter: true, effectiveUntil: true },
    })
    // Pin the taxonomy version at creation; claim never re-pins (see job-service).
    const taxonomyVersion = (await loadCurrentTaxonomy(tx)).version
    const jobs: Prisma.AiJobCreateManyInput[] = []
    for (const file of files) {
      const video = isVideo(file.mimeType)
      if (video && !(policy.faceConsent && policy.videoFaceConsent && policy.videoFaceEffectiveAfter &&
        file.uploadedAt > policy.videoFaceEffectiveAfter)) continue
      for (const { task, modelId, modelRevision, ...window } of grants) {
        if (!mediaAllowsTask(file.mimeType, task)) continue
        if (grantApplies(window, file.uploadedAt)) jobs.push({
          videoFaceConsent: video,
          userId, fileId: file.id, ...queueProfile({ task, modelId, modelRevision }), automatic: true, taxonomyVersion,
        })
      }
    }
    const { count: queued } = jobs.length ? await tx.aiJob.createMany({ data: jobs, skipDuplicates: true }) : { count: 0 }
    await delayAiForFiles(tx, userId, [...new Set(jobs.map(job => job.fileId))])
    // This internal checkpoint must not touch the file's user-visible updatedAt.
    await tx.$executeRaw(Prisma.sql`
      UPDATE files SET ai_automation_processed_at = UTC_TIMESTAMP(3)
      WHERE user_id = ${userId} AND id IN (${Prisma.join(files.map(file => file.id))})
    `)
    return { queued, more: files.length === FILE_BATCH }
  })
}
