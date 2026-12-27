import { HTTP } from '../../utils/http-status.js'
import { Prisma } from '@prisma/client'
import { isVideo, mediaAllowsTask, videoFaceEnabled } from './media-task-policy.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { defaultPolicy, grantApplies, policyChanges, taskSettingsSchema, type Policy } from './automation-policy.js'
import { loadCurrentTaxonomy } from './taxonomy-repository.js'
import { queueProfile } from './tasks.js'
import { delayAiForFiles } from './compression.js'

type Tx = Prisma.TransactionClient
const FILE_BATCH = 64
const WRITE_MAX_ATTEMPTS = 3
export const AUTOMATION_OWNER_BATCH = 12

async function write<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(run, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    } catch (error) {
      if (attempt >= WRITE_MAX_ATTEMPTS || !(error instanceof Prisma.PrismaClientKnownRequestError) ||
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
  const rows = await tx.$queryRaw<{ userId: string }[]>`
    SELECT user_id AS userId FROM ai_automation_policies WHERE user_id = ${userId} FOR UPDATE
  `
  return rows.length === 0 ? undefined : await tx.aiAutomationPolicy.findUniqueOrThrow({ where: { userId } })
}

function visiblePolicy(row: { consent: boolean; faceConsent: boolean; videoFaceConsent: boolean; tasks: Prisma.JsonValue }): Policy {
  return { consent: row.consent, faceConsent: row.faceConsent, videoFaceConsent: row.videoFaceConsent, tasks: taskSettingsSchema.parse(row.tasks) }
}

export async function readPolicy(userId: string) {
  const row = await prisma.aiAutomationPolicy.findUnique({ where: { userId } })
  return { ...(row ? visiblePolicy(row) : defaultPolicy()), videoFaceEnabled: videoFaceEnabled() }
}

async function videoConsentStart(tx: Tx, { policy, current }: { policy: Policy; current: NonNullable<Awaited<ReturnType<typeof lockPolicy>>> }) {
  if (!policy.videoFaceConsent) return null
  if (!videoFaceEnabled()) throw new HttpError(HTTP.BAD_REQUEST, 'VIDEO_FACE_DISABLED', 'Video face analysis is disabled.')
  if (current.videoFaceConsent) return current.videoFaceEffectiveAfter
  const [{ ts }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  return ts
}

async function revokeAutomaticWork(tx: Tx, options: {
  userId: string; stopped: ReturnType<typeof policyChanges>['stopped']; revokeVideo: boolean
}) {
  const { userId, stopped, revokeVideo } = options
  if (revokeVideo) {
    await tx.aiJob.updateMany({
      where: { userId, automatic: true, videoFaceConsent: true, status: { in: ['queued', 'leased'] } },
      data: { status: 'cancelled', automaticRevoked: true, videoFaceConsent: false, workerId: null,
        leaseHash: null, leaseExpiresAt: null, frameDigests: Prisma.DbNull, errorCode: 'AUTOMATION_DISABLED' },
    })
  }
  if (stopped.length === 0) return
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

function revokedConsent(current: Pick<Policy, 'consent' | 'faceConsent'>, { policy, revokeVideo }: { policy: Policy; revokeVideo: boolean }) {
  return revokeVideo || (current.consent && !policy.consent) || (current.faceConsent && !policy.faceConsent)
}

export function replacePolicy(userId: string, policy: Policy) {
  return write(async tx => {
    if (!await activeAdmin(tx, userId)) throw new HttpError(HTTP.FORBIDDEN, 'ADMIN_REQUIRED', 'Administrator access required.')
    await tx.aiAutomationPolicy.createMany({ data: [{ userId, ...defaultPolicy() }], skipDuplicates: true })
    const current = await lockPolicy(tx, userId)
    if (current === undefined) throw new Error('Automation policy missing after creation')
    const { stopped, changed, started } = policyChanges(visiblePolicy(current), policy)

    const videoFaceEffectiveAfter = await videoConsentStart(tx, { policy, current })
    const revokeVideo = current.videoFaceConsent && (!policy.videoFaceConsent || stopped.includes('face.analysis'))
    await revokeAutomaticWork(tx, { userId, stopped, revokeVideo })
    if (revokedConsent(current, { policy, revokeVideo })) {
      await tx.aiCanonicalPreview.deleteMany({ where: { userId } })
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
      ...(after !== undefined && after !== '' ? { userId: { gt: after } } : {}),
    },
    select: { userId: true }, orderBy: { userId: 'asc' }, take: AUTOMATION_OWNER_BATCH,
  })
}

type PendingUpload = { id: string; mimeType: string; uploadedAt: Date }
type AutomationPolicyRow = NonNullable<Awaited<ReturnType<typeof lockPolicy>>>

function permitsVideoUpload(policy: AutomationPolicyRow, uploadedAt: Date) {
  return policy.faceConsent && policy.videoFaceConsent && policy.videoFaceEffectiveAfter !== null &&
    uploadedAt > policy.videoFaceEffectiveAfter
}

async function buildUploadJobs(tx: Tx, options: { userId: string; files: PendingUpload[]; policy: AutomationPolicyRow }) {
  const { userId, files, policy } = options
  const grants = await tx.aiAutomationGrant.findMany({
    where: {
      userId, effectiveAfter: { lt: files[files.length - 1].uploadedAt },
      OR: [{ effectiveUntil: null }, { effectiveUntil: { gte: files[0].uploadedAt } }],
    },
    select: { task: true, modelId: true, modelRevision: true, effectiveAfter: true, effectiveUntil: true },
  })
  const taxonomyVersion = (await loadCurrentTaxonomy(tx)).version
  const jobs: Prisma.AiJobCreateManyInput[] = []
  for (const file of files) {
    const video = isVideo(file.mimeType)
    if (video && !permitsVideoUpload(policy, file.uploadedAt)) continue
    for (const { task, modelId, modelRevision, ...window } of grants) {
      if (!mediaAllowsTask(file.mimeType, task) || !grantApplies(window, file.uploadedAt)) continue
      jobs.push({
        videoFaceConsent: video,
        userId, fileId: file.id, ...queueProfile({ task, modelId, modelRevision }), automatic: true, taxonomyVersion,
      })
    }
  }
  return jobs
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

    const files = await tx.$queryRaw<PendingUpload[]>`
      SELECT id, mime_type AS mimeType, uploaded_at AS uploadedAt FROM files
      WHERE user_id = ${userId} AND status = 'active' AND ai_automation_processed_at IS NULL
        AND uploaded_at > ${start.effectiveAfter}
      ORDER BY uploaded_at, id LIMIT ${FILE_BATCH} FOR UPDATE SKIP LOCKED
    `
    if (files.length === 0) return { queued: 0, more: false }
    const jobs = await buildUploadJobs(tx, { userId, files, policy })
    const { count: queued } = jobs.length ? await tx.aiJob.createMany({ data: jobs, skipDuplicates: true }) : { count: 0 }
    await delayAiForFiles({ tx, userId, fileIds: [...new Set(jobs.map(job => job.fileId))] })
    await tx.$executeRaw(Prisma.sql`
      UPDATE files SET ai_automation_processed_at = UTC_TIMESTAMP(3)
      WHERE user_id = ${userId} AND id IN (${Prisma.join(files.map(file => file.id))})
    `)
    return { queued, more: files.length === FILE_BATCH }
  })
}
