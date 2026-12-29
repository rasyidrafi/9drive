import { ActionError } from './action-error.js'
import { conflictsWithMerge } from './action-book.js'
import { isSeparated } from './feedback.js'
import { coVisible, getFace, getPerson } from './match-evidence.js'
import type { Book, Face, Person } from './types.js'
import type { IdentityFields } from './views.js'

export type Identity = IdentityFields & { id: string }
export type IdentityChange = { before: Identity | null; after: Identity | null }

export function assertCompatibleIdentity(book: Book, cluster: Person) {
  if (cluster.identityId == null) return
  const faces = Object.values(book.faces).filter(face => !face.ignored)
  const members = faces.filter(face => face.personId === cluster.id)
  const byFile = new Map<string, Face[]>()
  for (const member of members) {
    const group = byFile.get(member.fileId)
    if (group) group.push(member)
    else byFile.set(member.fileId, [member])
  }
  for (const other of Object.values(book.people)) {
    if (other.id === cluster.id || other.identityId !== cluster.identityId) continue
    if (isSeparated(cluster, other) || faces.some(face => conflictsWithMerge(face, { personId: cluster.id, sourceId: other.id })))
      throw new ActionError('Identity link conflicts with a separation or rejection in this profile.')
    if (faces.some(face => face.personId === other.id && byFile.get(face.fileId)?.some(member => coVisible(member, face))))
      throw new ActionError('Review co-visible clusters in this profile before linking them.')
  }
}

function setIdentity(book: Book, { cluster, identity }: { cluster: Person; identity: Identity | null }): Book {
  const { id: identityId, name, hidden, coverId } = identity ?? { id: null, name: null, hidden: false, coverId: null }
  const updated = { ...cluster, identityId, name, hidden, coverId }
  const next = { ...book, people: { ...book.people, [updated.id]: updated } }
  if (identity !== null && cluster.identityId !== identity.id) assertCompatibleIdentity(next, updated)
  return next
}

export function changeLink(book: Book, { clusterId, identity, revealHidden }: {
  clusterId: string; identity: Identity | null; revealHidden?: boolean | undefined
}): Book {
  const cluster = getPerson(book.people, clusterId)
  if (cluster === undefined) throw new ActionError('Cluster not found.')
  if (identity === null) {
    if (cluster.hidden && revealHidden !== true) throw new ActionError('Unlinking this cluster requires confirmation to reveal it.')
  } else {
    if (cluster.identityId != null && cluster.identityId !== identity.id)
      throw new ActionError('Unlink the current identity before linking another.')
    if (identity.hidden) throw new ActionError('Unhide the identity before linking another cluster.')
  }
  return setIdentity(book, { cluster, identity })
}

function isHidden(book: Book, id: string | null) {
  return id !== null && getPerson(book.people, id)?.hidden === true
}

export function assertNoHiddenReveal({ before, after, allowDetach = false }: {
  before: Book; after: Book; allowDetach?: boolean
}) {
  for (const face of Object.values(before.faces)) {
    const next = getFace(after.faces, face.id)
    if (next === undefined || next.personId === face.personId || !isHidden(before, face.personId)) continue
    if (next.personId === null && allowDetach) continue
    if (!isHidden(after, next.personId)) throw new ActionError('Unhide the identity before moving its faces to a visible group.')
  }
}
