import { Prisma } from '@prisma/client'
import type { VerifiedReplacement } from '../compression/dependencies.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { parseFaceFrame, cropIdentityKey, sameLinkedPeopleSource } from './people-crop-identity.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceVersion } from './result-source.js'

const faceAnalysisTask = 'face.analysis'


type PreservedResult = {
  id: string
  userId: string
  fileId: string
  profileId: string | null
  modelId: string
  modelRevision: string
  completedAt: Date
  result: unknown
  frameDigests: unknown
  peopleSource: {
    available: boolean
    userId: string
    resultId: string
    profileId: string
    fileId: string
    version: Date
  } | null
}

function preservedProfile(result: Pick<PreservedResult, 'profileId' | 'modelId' | 'modelRevision'>) {
  if (result.profileId == null) return undefined
  const profile = historicalProfile(result.profileId) ?? getProfile(result.profileId)
  return profile?.task === faceAnalysisTask && profile.modelId === result.modelId &&
    profile.modelRevision === result.modelRevision ? profile : undefined
}

function hasCropConsent(result: PreservedResult, mimeType: string): boolean {
  const profile = preservedProfile(result)
  return profile !== undefined && mediaAllowsTask(mimeType, faceAnalysisTask) &&
    (!isVideo(mimeType) || profile.video === true)
}

type EligibleResult = PreservedResult & { profileId: string }

function eligibleCropResults(results: PreservedResult[], { before, after }: VerifiedReplacement): EligibleResult[] {
  return results.filter((result): result is EligibleResult =>
    result.profileId !== null && result.completedAt instanceof Date &&
    Number.isFinite(result.completedAt.getTime()) &&
    result.userId === before.userId && result.fileId === before.id &&
    sameLinkedPeopleSource(result.peopleSource, {
      userId: result.userId, resultId: result.id, profileId: result.profileId,
      fileId: result.fileId, version: result.completedAt,
    }) &&
    hasCropConsent(result, before.mimeType) && hasCropConsent(result, after.mimeType))
}

type CropIdentities = { oldIdentity: string; newIdentity: string }

function cropIdentities(
  { face, result, scopeEpoch, previous, sourceVersion, userId, fileId }: {
    face: { id: string; profileId: string; slot: number; sampleIndex?: number }
    result: EligibleResult
    scopeEpoch: number
    previous: string
    sourceVersion: string
    userId: string
    fileId: string
  },
): CropIdentities | null {
  const frame = parseFaceFrame({ result: result.result, frameDigests: result.frameDigests, slot: face.slot,
    frameIndex: face.sampleIndex, profile: preservedProfile(result) })
  if (!frame) return null
  const identity = {
    faceId: face.id, userId, fileId, profileId: face.profileId, resultId: result.id, scopeEpoch,
    version: result.completedAt.getTime(), digest: frame.digest, box: frame.box,
  }
  return {
    oldIdentity: cropIdentityKey({ ...identity, sourceVersion: previous }),
    newIdentity: cropIdentityKey({ ...identity, sourceVersion }),
  }
}

async function storedCrops(
  tx: Prisma.TransactionClient,
  { userId, profileIds, faceIds }: { userId: string; profileIds: string[]; faceIds: string[] },
): Promise<Map<string, { identity: string }>> {
  const rows = await tx.aiPeopleThumbnail.findMany({
    where: { userId, profileId: { in: profileIds }, faceId: { in: faceIds } },
    select: { userId: true, profileId: true, faceId: true, identity: true },
  })
  return new Map(rows.map(row => [`${row.userId}:${row.profileId}:${row.faceId}`, row]))
}

async function carryFaceCrop(
  tx: Prisma.TransactionClient,
  { face, result, scopeEpoch, storedIdentity, previous, sourceVersion, userId, fileId }: {
    face: { id: string; profileId: string; slot: number; sampleIndex?: number }
    result: EligibleResult
    scopeEpoch: number
    storedIdentity: string
    previous: string
    sourceVersion: string
    userId: string
    fileId: string
  },
) {
  if (result.profileId !== face.profileId) return
  const identities = cropIdentities({ face, result, scopeEpoch, previous, sourceVersion, userId, fileId })
  if (!identities || storedIdentity !== identities.oldIdentity) return
  await tx.aiPeopleThumbnail.updateMany({
    where: { userId, profileId: face.profileId, faceId: face.id, identity: identities.oldIdentity },
    data: { identity: identities.newIdentity },
  })
}

/* WHY: Only the exact old crop identity may be relabeled, and only its identity: stored
 * pixels and proof stay untouched, so a cached face is never re-rendered or blanked. */
async function carryCrops(tx: Prisma.TransactionClient, { replacement, previous, sourceVersion, results }: {
  replacement: VerifiedReplacement; previous: string; sourceVersion: string; results: PreservedResult[]
}) {
  const { before } = replacement
  const userId = before.userId
  const fileId = before.id
  const eligible = eligibleCropResults(results, replacement)
  if (!eligible.length) return
  const profileIds = [...new Set(eligible.map(result => result.profileId))]
  /* WHY: Publication already holds owner and file locks; share-lock the profile scopes so
   * concurrent epoch, disposition or grant changes serialize before any crop is relabeled. */
  const scopes = await tx.$queryRaw<{ profileId: string; scopeEpoch: number }[]>`
    SELECT profile_id AS profileId, scope_epoch AS scopeEpoch FROM ai_owner_profiles
    WHERE user_id = ${userId} AND profile_id IN (${Prisma.join(profileIds)})
      AND disposition <> 'erasing'
    FOR SHARE
  `
  if (!scopes.length) return
  const scopeEpochs = new Map(scopes.map(scope => [scope.profileId, scope.scopeEpoch]))
  const faces = await tx.aiPeopleFace.findMany({
    where: { userId, fileId, resultId: { in: eligible.map(result => result.id) }, profileId: { in: profileIds } },
    select: { id: true, userId: true, fileId: true, resultId: true, profileId: true, slot: true, sampleIndex: true },
  })
  const active = faces.filter(face => face.userId === userId && face.fileId === fileId)
  if (!active.length) return
  const stored = await storedCrops(tx, { userId, profileIds, faceIds: active.map(face => face.id) })
  const resultsById = new Map(eligible.map(result => [result.id, result]))
  for (const face of active) {
    const result = resultsById.get(face.resultId)
    const scopeEpoch = scopeEpochs.get(face.profileId)
    const storedCrop = stored.get(`${userId}:${face.profileId}:${face.id}`)
    if (!result || scopeEpoch === undefined || !storedCrop) continue
    await carryFaceCrop(tx, {
      face, result, scopeEpoch, storedIdentity: storedCrop.identity, previous, sourceVersion, userId, fileId,
    })
  }
}

/* DESIGN: Only the locked publication of this exact file can carry its analysis forward.
 * Keep lease identity, attempt, model, consent, result ID and People links unchanged. */
export async function preserveAnalysis(tx: Prisma.TransactionClient, replacement: VerifiedReplacement) {
  const { before, after } = replacement
  const video = isVideo(before.mimeType)
  const scope = { userId: before.userId, fileId: before.id,
    ...(video ? { task: faceAnalysisTask, videoFaceConsent: true } : {}) }
  const previous = resultSourceVersion(before)
  const sourceVersion = resultSourceVersion(after)
  const where = { ...scope, sourceVersion: previous, automaticRevoked: false, status: { in: ['queued', 'leased', 'completed', 'failed'] } }
  // WHY: A failed or cancelled replacement attempt does not revoke its last publication.
  const published = { ...scope, sourceVersion: previous }
  const results = await tx.aiResult.findMany({
    where: { ...published, task: faceAnalysisTask },
    select: {
      id: true, userId: true, fileId: true, profileId: true, modelId: true, modelRevision: true,
      completedAt: true, result: true, frameDigests: true,
      peopleSource: { select: { available: true, userId: true, resultId: true, profileId: true, fileId: true, version: true } },
    },
  })
  // WHY: Prepared frames belong to the original bytes, not the verified replacement.
  await tx.aiJob.updateMany({ where, data: { sourceVersion, ...(before.mimeType === 'image/webp' ? { inputPreparationId: null } : {}) } })
  await tx.aiResult.updateMany({ where: published, data: { sourceVersion } })
  await carryCrops(tx, { replacement, previous, sourceVersion, results })
  // WHY: Published observations read their original canvas by exact digest. Never relabel
  // WHY: those bytes as fresh input for the compressed object or delete their receipts.
  if (!video) return
  /* WHY: Unclaimed jobs bind to the active object at claim. For a missing job only,
   * let the upload reconciler check original upload time, current grants and video consent. */
  if (!await tx.aiJob.count({ where: { fileId: before.id, userId: before.userId, task: faceAnalysisTask } })) {
    await tx.file.updateMany({ where: { id: after.id, userId: after.userId, status: 'active', providerFileId: after.providerFileId },
      data: { aiAutomationProcessedAt: null } })
  }
}
