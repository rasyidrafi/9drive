import type { AiPeopleFace } from '@prisma/client'
import { ActionError } from './action-error.js'
import { faceDecision, readFace } from './storage-rows.js'
import { applyFaceDisposition, type FaceDispositionAction } from './face-disposition-pure.js'
import type { Face } from './types.js'
import { conflict, missing, type Tx } from '../people-repository.js'

export { applyFaceDisposition, type FaceDispositionAction }

export type FaceDispositionResult = {
  restoredIds: string[]
  affectedPersonIds: string[]
}

export async function clearDispositionQuestions(tx: Tx, { userId, profileId, personIds }: {
  userId: string
  profileId: string
  personIds: Iterable<string>
}) {
  const ids = [...new Set(personIds)]
  if (!ids.length) return
  await tx.aiPeopleQuestion.deleteMany({ where: { userId, profileId, OR: [
    { firstId: { in: ids } }, { secondId: { in: ids } },
  ] } })
}

function assertTransition(row: AiPeopleFace, action: Exclude<FaceDispositionAction, 'resume'>) {
  if (action === 'ignore' && row.ignored) throw new ActionError('Face is already ignored.')
  if (action === 'restore' && !row.ignored) throw new ActionError('Face is not ignored.')
  if (action === 'unassign' && (row.ignored || row.clusterId === null))
    throw new ActionError('Face is not assigned.')
}

export async function transitionFaces(tx: Tx, { userId, profileId, ids, action }: {
  userId: string
  profileId: string
  ids: string[]
  action: Exclude<FaceDispositionAction, 'resume'>
}): Promise<FaceDispositionResult> {
  if (new Set(ids).size !== ids.length) throw new ActionError('Face IDs must be unique.')
  const rows = await tx.aiPeopleFace.findMany({
    where: { userId, profileId, id: { in: ids } },
    include: { rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } } },
  })
  if (rows.length !== ids.length) throw missing()
  for (const row of rows) assertTransition(row, action)

  const affectedPersonIds = [...new Set(rows.flatMap(row => row.clusterId !== null ? [row.clusterId] : []))]
  for (const row of rows) {
    const before = readFace(row)
    const previousPersonId = applyFaceDisposition(before, action)
    const changed = await tx.aiPeopleFace.updateMany({
      where: { userId, profileId, id: row.id, resultId: row.resultId, fileId: row.fileId, slot: row.slot,
        clusterId: row.clusterId, ignored: row.ignored },
      data: { ...faceDecision(before), ignored: before.ignored === true },
    })
    if (changed.count !== 1) throw conflict()
    if (action === 'unassign' && previousPersonId !== null) {
      await tx.aiPeopleRejection.createMany({
        data: [{ userId, profileId, faceId: row.id, clusterId: previousPersonId }],
        skipDuplicates: true,
      })
    }
  }

  await tx.aiPeopleWork.deleteMany({ where: { userId, profileId, faceId: { in: ids } } })
  await tx.peopleIdentity.updateMany({ where: { userId, coverId: { in: ids } }, data: { coverId: null } })
  await clearDispositionQuestions(tx, { userId, profileId, personIds: affectedPersonIds })

  return {
    restoredIds: action === 'ignore' ? [] : rows.map(row => row.id),
    affectedPersonIds,
  }
}
