import { z } from 'zod'
import type { AiPeopleFace } from '@prisma/client'
import { conflict, digest, locked, missing, writer, type Tx } from '../people-repository.js'
import { parseFaceFrame } from '../people-crop-identity.js'
import { loadThumbnailSourceTx } from '../people-thumbnail-access.js'
import type { PeopleConfig } from './config.js'
import { revision } from './identity-contract.js'
import { editPeople } from './identity-edits.js'

const maxPersonNameLength = 191

export const frameFaceAction = z.strictObject({
  revision, frameIndex: z.int().nonnegative(),
  action: z.discriminatedUnion('type', [
    z.strictObject({ type: z.enum(['ignore', 'restore', 'unassign']) }),
    z.strictObject({ type: z.literal('move'), personId: z.uuid() }),
    z.strictObject({ type: z.literal('create'), name: z.string().trim().min(1).max(maxPersonNameLength).optional() }),
  ]),
})

type Operation = z.infer<typeof frameFaceAction>
type FrameRow = AiPeopleFace

function indices(value: AiPeopleFace['frames']): number[] {
  return Array.isArray(value) ? value.filter((index): index is number => typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) : []
}

export function partitionFrame(row: Pick<FrameRow, 'frames' | 'sampleIndex'>, { frameIndex, representative }: {
  frameIndex: number; representative: number
}) {
  const frames = indices(row.frames)
  if (!frames.includes(frameIndex) || !frames.includes(representative)) throw missing()
  const remaining = frames.filter(index => index !== frameIndex)
  if (!remaining.length) return null
  return frameIndex === representative
    ? { keep: [frameIndex], child: remaining, selectedChild: false, sampleIndex: remaining[0] }
    : { keep: remaining, child: [frameIndex], selectedChild: true, sampleIndex: frameIndex }
}

async function materialize(tx: Tx, { row, split }: { row: FrameRow; split: ReturnType<typeof partitionFrame> }) {
  if (split === null) return { selected: row, childId: null }
  const { userId, profileId, resultId, fileId, slot, evidenceKey } = row
  const id = digest([userId, resultId, slot, split.sampleIndex, 'people-frame-v1'])
  const child = await tx.aiPeopleFace.create({ data: {
    id, userId, profileId, resultId, fileId, slot, evidenceKey, sampleIndex: split.sampleIndex,
    frames: split.child, clusterId: row.clusterId, confirmed: row.confirmed, skipped: row.skipped,
    // WHY: The embedding belongs to the original representative, not the other frames.
    core: false, quality: 0, suggestion: row.suggestion, alternative: row.alternative,
  } })
  const rejected = await tx.aiPeopleRejection.findMany({ where: { userId, profileId, faceId: row.id }, select: { clusterId: true } })
  if (rejected.length) await tx.aiPeopleRejection.createMany({ data: rejected.map(({ clusterId }) => ({ userId, profileId, clusterId, faceId: id })) })
  await tx.aiPeopleFace.update({ where: { userId, id: row.id }, data: { frames: split.keep } })
  return { selected: split.selectedChild ? child : row, childId: child.id }
}

async function unassignFrame(tx: Tx, { row, ignored }: { row: FrameRow; ignored: boolean }) {
  const { userId, profileId, id, clusterId } = row
  if (clusterId !== null) {
    await tx.aiPeopleRejection.createMany({ data: [{ userId, profileId, clusterId, faceId: id }], skipDuplicates: true })
    await tx.peopleIdentity.updateMany({ where: { userId, coverId: id }, data: { coverId: null } })
  }
  await tx.aiPeopleFace.update({ where: { id, userId }, data: {
    clusterId: null, confirmed: false, core: false, suggestion: null, alternative: null, ignored, skipped: ignored,
  } })
  await tx.aiPeopleWork.deleteMany({ where: { userId, profileId, faceId: id } })
}

async function editableFrame(tx: Tx, { userId, id, frameIndex, action }: Pick<Operation, 'frameIndex' | 'action'> & { userId: string; id: string }) {
  const row = await tx.aiPeopleFace.findFirst({ where: { userId, id }, include: {
    cluster: { select: { identity: { select: { hidden: true } } } },
    source: { select: { result: { select: { result: true, frameDigests: true } } } },
  } })
  if (!row || row.cluster?.identity?.hidden || row.ignored !== (action.type === 'restore')) throw missing()
  const { fileId } = row
  const files = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM files WHERE id=${fileId} AND user_id=${userId} FOR UPDATE`
  if (!files.length) throw missing()
  await loadThumbnailSourceTx(tx, { userId, id, frameIndex, allowIgnored: action.type === 'restore' })
  const representative = parseFaceFrame({ ...row.source.result, slot: row.slot, frameIndex: row.sampleIndex })
  if (!representative) throw missing()
  return await materialize(tx, { row, split: partitionFrame(row, { frameIndex, representative: representative.frameIndex }) })
}

export async function editFrameFace(tx: Tx, { userId, id, frameIndex, revision, action, config }: Operation & {
  userId: string; id: string; config: PeopleConfig
}) {
  await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR UPDATE`
  const owner = await writer(tx, { userId, revision })
  if (!owner.enabled || !owner.indexing) throw locked()
  const { selected: row, childId } = await editableFrame(tx, { userId, id, frameIndex, action })
  if (action.type === 'move' || action.type === 'create') {
    if (action.type === 'move') {
      const target = await tx.aiCluster.findFirst({ where: { userId, profileId: row.profileId, id: action.personId },
        select: { identity: { select: { hidden: true } } } })
      if (!target || target.identity?.hidden) throw conflict()
    }
    await editPeople(tx, { userId, config, revision: revision + 1, action: { ...action, ids: [row.id] } })
  } else await unassignFrame(tx, { row, ignored: action.type === 'ignore' })
  await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
  return cropToPrepare({ action, selectedId: row.id, childId })
}

function cropToPrepare({ action, selectedId, childId }: { action: Operation['action']; selectedId: string; childId: string | null }) {
  if (action.type === 'restore') return selectedId
  return action.type === 'ignore' && childId === selectedId ? null : childId
}
