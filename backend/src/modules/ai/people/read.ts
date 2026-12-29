import { access, conflict, locked, type Tx } from '../people-repository.js'
import { type CardList, gridCardPage } from './card-page.js'
import { facePage } from './face-page.js'
import { activeObservation, fromObservations, observationCluster, observationScope, type ReadScope } from './read-scope.js'
import type { FaceList } from './views.js'
import { hintVisibleCovers } from '../people-thumbnail-hints.js'

type VersionedRead = ReadScope & { revision?: number | undefined }

export async function liveIdentityCover(tx: Tx, { userId, identityId, faceId }: {
  userId: string; identityId: string; faceId: string
}) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT a.id ${fromObservations} ${observationCluster}
    WHERE ${observationScope({ userId })} AND ${activeObservation} AND a.id=${faceId} AND c.identity_id=${identityId}`
  return rows.length > 0
}

export async function currentRevision(tx: Tx, { userId, revision }: VersionedRead) {
  const owner = await access(tx, userId)
  if (!owner.enabled || !owner.indexing) throw locked()
  if (revision !== undefined && owner.revision !== revision) throw conflict()
  return owner.revision
}

export async function readPeoplePage(tx: Tx, options: VersionedRead & CardList) {
  const revision = await currentRevision(tx, options)
  const page = await gridCardPage(tx, options)
  if (!options.hidden) hintVisibleCovers(options.userId, page.items.flatMap(item =>
    item.coverId !== null && item.coverId !== '' ? [item.coverId] : []))
  return { revision, ...page }
}

export async function readFacesPage(tx: Tx, options: VersionedRead & FaceList) {
  const revision = await currentRevision(tx, options)
  return { revision, ...await facePage(tx, options) }
}
