import type { AiJob, Prisma } from '@prisma/client'
import { cropIdentityKey, parseFaceFrame } from './people-crop-identity.js'
import { insertSources } from './people-repository.js'
import { withPeoplePolicy } from './people/policy.js'
import { observe } from './people/sync-observations.js'
import { getProfile } from './profile-catalog.js'
import { profileSpace } from './vector/points.js'
import { loadSourcesTx } from './vector-source.js'

type Tx = Prisma.TransactionClient
type Stored = { identity: string; image: Uint8Array<ArrayBuffer>; proof: string }

// WHY: Save exact pixels before cascade deletion, only within the replacement transaction.
export async function snapshotCrops(tx: Tx, { job, resultId }: { job: AiJob; resultId: string }) {
  const { userId, profileId, fileId } = job
  if (job.task !== 'face.analysis' || profileId === null || !getProfile(profileId)?.peoplePolicy) return []
  return await tx.aiPeopleThumbnail.findMany({
    where: { userId, profileId, face: { fileId, resultId, source: { available: true,
      scope: { enabled: true, owner: { enabled: true } } } } },
    select: { identity: true, image: true, proof: true },
  })
}

export async function restoreMatchingCrops(tx: Tx, { job, resultId, crops }: {
  job: AiJob; resultId: string; crops: Stored[]
}) {
  const { userId, profileId, sourceVersion, fileId } = job
  if (profileId === null || sourceVersion === null || !crops.length) return
  const profile = getProfile(profileId)
  if (!profile?.peoplePolicy) return
  const source = (await loadSourcesTx(tx, { userId, resultIds: [resultId] })).at(0)
  if (!source || source.profileId !== profileId || source.fileId !== fileId) return
  const faces = withPeoplePolicy(profileId, () => observe(profileSpace(profile), source).map(row => row.face))
  const pixels = new Map(crops.map(row => [row.identity, row]))
  const data = faces.flatMap(face => {
    const frame = parseFaceFrame({ result: source.result, frameDigests: source.frameDigests, slot: face.slot, profile })
    if (!frame) return []
    const row = pixels.get(cropIdentityKey({ userId, fileId, sourceVersion, ...frame }))
    return row ? [{ ...row, userId, profileId, faceId: face.id }] : []
  })
  if (!data.length) return
  await insertSources(tx, [{ userId, profileId, resultId, version: source.completedAt, faces }])
  await tx.aiPeopleThumbnail.createMany({ data })
  await tx.aiPeopleScope.updateMany({ where: { userId, profileId }, data: { workKey: null, cursor: null } })
}
