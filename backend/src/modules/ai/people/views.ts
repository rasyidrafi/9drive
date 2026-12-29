import { missing, type Inventory } from '../people-repository.js'
import type { PeopleCard } from './identity-contract.js'

export type IdentityFields = { name: string | null; hidden: boolean; coverId: string | null }
export type ReadCluster = IdentityFields & { id: string; identityId: string | null; provisional: boolean }
export type ReadFace = {
  id: string; fileId: string; profileId: string; date: Date; slot: number; personId: string | null
  confirmed: boolean; core: boolean; skipped: boolean; suggestion: string | null; alternative: string | null
  ignored?: boolean | undefined; frameCount?: number | undefined
}
export type FaceList = {
  view: 'identity' | 'person' | 'review' | 'unassigned' | 'ignored'
  personId?: string | undefined
  frames?: '1' | undefined
  offset: number
  limit: number
}

function sortedFaces(faces: readonly ReadFace[]) {
  return [...faces].sort((left, right) => right.date.getTime() - left.date.getTime() || left.fileId.localeCompare(right.fileId) ||
    left.profileId.localeCompare(right.profileId) || left.slot - right.slot || left.id.localeCompare(right.id))
}

type Group = { card: PeopleCard; faces: ReadFace[] }

function summarize({ id, kind, cluster, faces }: { id: string; kind: PeopleCard['kind']; cluster: ReadCluster; faces: ReadFace[] }): Group {
  const manual = faces.find(face => face.id === cluster.coverId)
  const best = [...faces].sort((left, right) => Number(right.confirmed) - Number(left.confirmed) ||
    Number(right.core) - Number(left.core) || left.profileId.localeCompare(right.profileId)).at(0)
  return { faces, card: {
    id, kind, identityId: cluster.identityId, name: cluster.name, hidden: cluster.hidden,
    provisional: kind === 'cluster' && cluster.provisional,
    clusterIds: [...new Set(faces.flatMap(face => face.personId === null ? [] : [face.personId]))].sort(),
    profileIds: [...new Set(faces.map(face => face.profileId))].sort(),
    photoCount: new Set(faces.map(face => face.fileId)).size,
    coverId: (manual ?? best)?.id ?? null, manualCover: manual !== undefined,
  } }
}

function groupsBy(faces: ReadFace[], key: (face: ReadFace) => string | null) {
  const result = new Map<string, ReadFace[]>()
  for (const face of faces) {
    const id = key(face)
    if (id === null) continue
    const group = result.get(id)
    if (group) group.push(face)
    else result.set(id, [face])
  }
  return result
}

function cards(groups: Iterable<Group>) {
  return [...groups].map(group => group.card).sort((left, right) => right.photoCount - left.photoCount ||
    left.id.localeCompare(right.id) || left.kind.localeCompare(right.kind))
}

function facePage(faces: ReadFace[], { offset, limit, byFile }: { offset: number; limit: number; byFile: boolean }) {
  if (!byFile) return faces.slice(offset, offset + limit)
  const files = new Set([...new Set(faces.map(face => face.fileId))].slice(offset, offset + limit))
  return faces.filter(face => files.has(face.fileId))
}

export function peopleViews({ clusters, faces: rows }: { clusters: ReadonlyMap<string, ReadCluster>; faces: readonly ReadFace[] }) {
  const sorted = sortedFaces(rows)
  const faces = sorted.filter(face => face.ignored !== true)
  const ignored = sorted.filter(face => face.ignored === true)
  const local = new Map<string, Group>()
  for (const [id, members] of groupsBy(faces, face => face.personId)) {
    const cluster = clusters.get(id)
    if (cluster) local.set(id, summarize({ id, kind: 'cluster', cluster, faces: members }))
  }
  const identities = new Map<string, Group>()
  for (const [id, members] of groupsBy(faces, face => local.get(face.personId ?? '')?.card.identityId ?? null)) {
    const cluster = clusters.get(members.at(0)?.personId ?? '')
    if (cluster) identities.set(id, summarize({ id, kind: 'identity', cluster, faces: members }))
  }
  function choice(face: ReadFace, id: string | null) {
    if (id === null || id === '' || face.ignored === true || face.skipped || face.confirmed) return null
    const person = local.get(id)?.card
    return person && !person.hidden && person.profileIds.includes(face.profileId) ? person : null
  }
  const review = faces.filter(face => local.get(face.personId ?? '')?.card.hidden !== true &&
    choice(face, face.suggestion) !== null && choice(face, face.alternative) !== null)

  function album(view: FaceList['view'], id: string | undefined) {
    if (view !== 'person' && view !== 'identity') return undefined
    const groups = view === 'person' ? local : identities
    const group = id === undefined ? undefined : groups.get(id)
    if (group === undefined) throw missing()
    return group
  }

  function list({ view, personId, offset, limit }: FaceList) {
    const group = album(view, personId)
    const all = view === 'ignored' ? ignored : (group?.faces ?? (view === 'review' ? review : faces.filter(face => face.personId === null || face.personId === '')))
    return {
      person: group?.card ?? null,
      total: group?.card.photoCount ?? all.length,
      items: facePage(all, { offset, limit, byFile: group !== undefined }).map(face => ({
        id: face.id, fileId: face.fileId, slot: face.slot, personId: face.ignored === true ? null : face.personId, profileId: face.profileId,
        confirmed: face.confirmed, skipped: face.skipped, date: face.date,
        ignored: face.ignored === true, frameCount: Math.max(face.frameCount ?? 1, 1),
        suggestion: choice(face, face.suggestion), alternative: choice(face, face.alternative),
      })),
    }
  }
  return { people: cards(local.values()), unified: cards([
    ...identities.values(), ...[...local.values()].filter(group => group.card.identityId === null),
  ]), list, review: review.length }
}

function allowedChoice(id: string | null | undefined, rejected: readonly string[]) {
  return id == null || id === '' || rejected.includes(id) ? null : id
}

export function views({ book, active, ignored: ignoredIds, dates }: Inventory) {
  const clusters = new Map(Object.values(book.people).map(person => [person.id, {
    ...person, identityId: person.identityId ?? null, provisional: !!person.provisional,
  }]))
  const faces = Object.values(book.faces).flatMap(face => {
    const date = dates.get(face.fileId)
    const isIgnored = face.ignored === true
    const listedIgnored = isIgnored && ignoredIds?.has(face.id) === true
    if (!date || (isIgnored ? !listedIgnored : !active.has(face.id))) return []
    return [{ ...face, date, profileId: face.space, core: !!face.core, ignored: isIgnored,
      frameCount: Math.max(face.frames?.length ?? 0, 1),
      suggestion: allowedChoice(face.suggestion, face.rejected),
      alternative: allowedChoice(face.alternative, face.rejected) }]
  })
  return peopleViews({ clusters, faces })
}
