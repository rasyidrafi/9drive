import { HTTP } from '../../utils/http-status.js'
import { Prisma } from '@prisma/client'
import { isVideo, mediaAllowsTask, videoFaceEnabled } from './media-task-policy.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { defaultPolicy, grantApplies, policyChanges, samePolicy, taskSettingsSchema, resolveFaceConsent, type Policy, type PolicyInput } from './automation-policy.js'
import { loadCurrentTaxonomy } from './taxonomy-repository.js'
import { isModelAgnostic } from './tasks.js'
import { delayAiForFiles } from './compression.js'
import { getProfile, historicalProfile } from './profiles.js'
import { attachUploadPreparations } from './prepared-input-admission.js'
import { automationSnapshot } from './automation-snapshot.js'
import { lockOwnerProfile, profileUnavailable } from './owner-profile.js'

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

function visiblePolicy(row: AutomationPolicyRow): Policy {
  const { policyVersion, consent, faceConsent, videoFaceConsent } = row
  return { policyVersion, consent, faceConsent, videoFaceConsent, tasks: taskSettingsSchema.parse(row.tasks) }
}

async function policyResponse(tx: Tx, { userId, policy, effectiveAt }: { userId: string; policy: Policy; effectiveAt?: Date }) {
  return {
    ...policy,
    videoFaceEnabled: videoFaceEnabled(),
    ...await automationSnapshot(tx, userId),
    ...(effectiveAt !== undefined ? { effectiveAt } : {}),
  }
}

export function readPolicy(userId: string) {
  return prisma.$transaction(async tx => {
    const row = await tx.aiAutomationPolicy.findUnique({ where: { userId } })
    return await policyResponse(tx, { userId, policy: row ? visiblePolicy(row) : defaultPolicy() })
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
}

function videoConsentStart({ policy, current, now }: { policy: Policy; current: AutomationPolicyRow; now: Date }) {
  if (!policy.videoFaceConsent) return null
  if (current.videoFaceConsent) return current.videoFaceEffectiveAfter
  if (!videoFaceEnabled()) throw new HttpError(HTTP.BAD_REQUEST, 'VIDEO_FACE_DISABLED', 'Video face analysis is disabled.')
  return now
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

function revokedConsent(current: Pick<Policy, 'consent' | 'faceConsent'>, policy: Policy) {
  return (current.consent && !policy.consent) || (current.faceConsent && !policy.faceConsent)
}

async function validatePolicyProfiles(tx: Tx, { userId, before, policy, started }: {
  userId: string; before: Policy; policy: Policy; started: ReturnType<typeof policyChanges>['started']
}) {
  const profiles = policy.tasks.flatMap(row => {
    if (!('profileId' in row) || row.profileId === null) return []
    const previous = before.tasks.find(old => old.task === row.task)
    return previous && 'profileId' in previous && row.profileId === previous.profileId &&
      !started.some(grant => grant.task === row.task) ? [] : [{ task: row.task, id: row.profileId }]
  })
  for (const { id, task } of profiles.sort((left, right) => left.id.localeCompare(right.id))) {
    if (getProfile(id)?.task !== task) {
      throw new HttpError(HTTP.BAD_REQUEST, 'AI_PROFILE_NOT_ALLOWED', 'Choose a catalog profile for this task.')
    }
    const scope = await lockOwnerProfile(tx, { userId, profileId: id })
    if (scope.disposition !== 'available') throw profileUnavailable()
  }
}

async function applyPolicy(tx: Tx, { userId, current, policy }: { userId: string; current: AutomationPolicyRow; policy: Policy }) {
  const before = visiblePolicy(current)
  const { stopped, changed, started } = policyChanges(before, policy)
  await validatePolicyProfiles(tx, { userId, before, policy, started })
  const [{ ts: now }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  const videoFaceEffectiveAfter = videoConsentStart({ policy, current, now })
  const revokeVideo = current.videoFaceConsent && !policy.videoFaceConsent
  await revokeAutomaticWork(tx, { userId, stopped, revokeVideo })
  if (revokedConsent(current, policy)) await tx.aiCanonicalPreview.deleteMany({ where: { userId } })
  else if (revokeVideo) await tx.aiCanonicalPreview.deleteMany({ where: { userId, file: { mimeType: { startsWith: 'video/' } } } })
  if (changed.length) {
    const { count } = await tx.aiAutomationGrant.updateMany({
      where: { userId, task: { in: changed }, effectiveUntil: null, effectiveAfter: { lt: now } },
      data: { effectiveUntil: now },
    })
    if (count !== changed.length) {
      throw new HttpError(HTTP.CONFLICT, 'AI_POLICY_BOUNDARY_CONFLICT', 'Retry the policy change on a new clock tick.')
    }
  }
  if (started.length) await tx.aiAutomationGrant.createMany({
    data: started.map(grant => ({ userId, ...grant, effectiveAfter: now })),
  })
  const updated = { ...policy, policyVersion: current.policyVersion + 1 }
  await tx.aiAutomationPolicy.update({ where: { userId }, data: { ...updated, videoFaceEffectiveAfter } })
  return await policyResponse(tx, { userId, policy: updated, effectiveAt: now })
}

export function replacePolicy(userId: string, input: PolicyInput) {
  return write(async tx => {
    if (!await activeAdmin(tx, userId)) throw new HttpError(HTTP.FORBIDDEN, 'ADMIN_REQUIRED', 'Administrator access required.')
    await tx.aiAutomationPolicy.createMany({ data: [{ userId, ...defaultPolicy() }], skipDuplicates: true })
    const current = await lockPolicy(tx, userId)
    if (current === undefined) throw new Error('Automation policy missing after creation')
    if (current.policyVersion !== input.policyVersion) {
      throw new HttpError(HTTP.CONFLICT, 'AI_POLICY_CONFLICT', 'Automation settings changed. Refresh and try again.')
    }
    const before = visiblePolicy(current)
    const face = input.tasks.find(row => row.task === 'face.analysis' && row.enabled)
    const profile = face && 'profileId' in face && face.profileId !== null ? getProfile(face.profileId) : undefined
    const policy = resolveFaceConsent(input, { before, videoSupported: videoFaceEnabled() && profile?.video === true })
    if (samePolicy(before, policy)) return await policyResponse(tx, { userId, policy: before })
    return await applyPolicy(tx, { userId, current, policy })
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

async function automationProfiles(tx: Tx, userId: string) {
  const grants = await tx.aiAutomationGrant.findMany({ where: { userId, profileId: { not: null }, profile: { retiredAt: null } },
    distinct: ['profileId'], select: { profileId: true } })
  const profiles = new Map<string, ReturnType<typeof getProfile>>()
  for (const profileId of grants.flatMap(grant => grant.profileId ?? []).sort()) {
    const profile = getProfile(profileId) ?? historicalProfile(profileId)
    if (!profile) throw new Error('Automation grant refers to a missing catalog profile')
    const scope = await lockOwnerProfile(tx, { userId, profileId })
    profiles.set(profileId, scope.disposition === 'available' ? profile : undefined)
  }
  return profiles
}

type AutomationProfiles = Awaited<ReturnType<typeof automationProfiles>>

function uploadQueueTarget({ task, profileId }: { task: string; profileId: string | null }, { profiles, video }: {
  profiles: AutomationProfiles; video: boolean
}) {
  if (profileId === null) return isModelAgnostic(task) ? { task, profileId, modelId: '', modelRevision: '' } : null
  const profile = profiles.get(profileId)
  if (profile?.task !== task || (video && !profile.video)) return null
  return { task, profileId, modelId: profile.modelId, modelRevision: profile.modelRevision }
}

async function buildUploadJobs(tx: Tx, options: {
  userId: string; files: PendingUpload[]; policy: AutomationPolicyRow; profiles: AutomationProfiles
}) {
  const { userId, files, policy, profiles } = options
  const grants = await tx.aiAutomationGrant.findMany({
    where: {
      userId, effectiveAfter: { lt: files[files.length - 1].uploadedAt },
      OR: [{ effectiveUntil: null }, { effectiveUntil: { gte: files[0].uploadedAt } }],
    },
    select: { task: true, profileId: true, effectiveAfter: true, effectiveUntil: true },
  })
  const taxonomyVersion = (await loadCurrentTaxonomy(tx)).version
  const jobs: Prisma.AiJobCreateManyInput[] = []
  for (const file of files) {
    const video = isVideo(file.mimeType)
    if (video && !permitsVideoUpload(policy, file.uploadedAt)) continue
    for (const grant of grants) {
      if (!mediaAllowsTask(file.mimeType, grant.task) || !grantApplies(grant, file.uploadedAt)) continue
      const target = uploadQueueTarget(grant, { profiles, video })
      if (target === null) continue
      jobs.push({ ...target, videoFaceConsent: video, userId, fileId: file.id, automatic: true, taxonomyVersion })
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
    const profiles = await automationProfiles(tx, userId)

    const files = await tx.$queryRaw<PendingUpload[]>`
      SELECT id, mime_type AS mimeType, uploaded_at AS uploadedAt FROM files
      WHERE user_id = ${userId} AND status = 'active' AND ai_automation_processed_at IS NULL AND provider = 's3' AND pending_sha256 IS NULL
        AND uploaded_at > ${start.effectiveAfter}
      ORDER BY uploaded_at, id LIMIT ${FILE_BATCH} FOR UPDATE SKIP LOCKED
    `
    if (files.length === 0) return { queued: 0, more: false }
    const jobs = await buildUploadJobs(tx, { userId, files, policy, profiles })
    await attachUploadPreparations(tx, { userId, jobs })
    const { count: queued } = jobs.length ? await tx.aiJob.createMany({ data: jobs, skipDuplicates: true }) : { count: 0 }
    await delayAiForFiles({ tx, userId, fileIds: [...new Set(jobs.map(job => job.fileId))] })
    await tx.$executeRaw(Prisma.sql`
      UPDATE files SET ai_automation_processed_at = UTC_TIMESTAMP(3)
      WHERE user_id = ${userId} AND id IN (${Prisma.join(files.map(file => file.id))})
    `)
    return { queued, more: files.length === FILE_BATCH }
  })
}
