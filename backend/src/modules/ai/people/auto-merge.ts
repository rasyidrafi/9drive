import { ActionBook, conflictsWithMerge, mergePeople, type Merge } from './action-book.js'
import { getProfile } from '../profile-catalog.js'
import { isSeparated } from './feedback.js'
import { coVisible, cosine, getPerson } from './match-evidence.js'
import { matchingVector, peoplePolicy, peoplePolicyVersion, withPeoplePolicy } from './policy.js'
import { hasVectorEvidence, isIndependent, representatives } from './representatives.js'
import type { Book, Face, Person } from './types.js'

type Input = {
  target: string
  mergePeers?: ReadonlySet<string>
  vectors: ReadonlyMap<string, number[]>
  complete: boolean
  active: ReadonlySet<string>
}

type Group = {
  person: Person
  members: Face[]
  positive: Face[]
  negative: Face[]
}

function candidateIds(faces: Face[], input: Input): Set<string> {
  const ids = new Set([input.target])
  for (const { id, personId } of faces) {
    if (personId !== null && input.active.has(id) && input.vectors.has(id)) ids.add(personId)
  }
  return ids
}

function eligibleReferences(faces: Face[], active: Input['active']): Map<string, Face[]> {
  const refs = new Map<string, Face[]>()
  for (const face of faces) {
    if (!active.has(face.id) || !hasVectorEvidence(face)) continue
    const ids = new Set(face.rejected)
    if (face.personId !== null) ids.add(face.personId)
    for (const id of ids) {
      const list = refs.get(id) ?? []
      list.push(face)
      refs.set(id, list)
    }
  }
  return refs
}

function evidence(book: Book, input: Input): Group[] {
  const faces = Object.values(book.faces).filter((face) => !face.ignored)
  const refs = eligibleReferences(faces, input.active)
  const groups = new Map<string, Group>()
  for (const id of candidateIds(faces, input)) {
    const person = getPerson(book.people, id)
    if (!person) continue
    const rows = refs.get(id) ?? []
    const { positive, negative } = representatives(rows, id)
    const nearby = rows.filter(face => face.rejected.includes(id) && input.vectors.has(face.id))
    groups.set(id, { person, members: [], positive, negative: [...new Set([...negative, ...nearby])] })
  }
  for (const face of faces) {
    if (face.personId !== null) groups.get(face.personId)?.members.push(face)
  }
  return [...groups.values()]
}

function independentSupport({ positive: first }: Group, { positive: second }: Group): boolean {
  return first.some((left, index) => first.slice(index + 1).some((right) => {
    const independent = second.filter((face) => isIndependent(face, left) && isIndependent(face, right))
    return independent.length >= 2
  }))
}

function sharesFrame(left: Group, right: Group): boolean {
  const byFile = new Map<string, Face[]>()
  for (const face of left.members) {
    const faces = byFile.get(face.fileId) ?? []
    faces.push(face)
    byFile.set(face.fileId, faces)
  }
  return right.members.some((face) => byFile.get(face.fileId)?.some((other) => coVisible(face, other)))
}

function hasAlbumConflict(left: Person, right: Person): boolean {
  return left.hidden !== right.hidden || isSeparated(left, right)
}

function needsIdentityReview(left: Person, right: Person): boolean {
  return (left.identityId ?? null) !== (right.identityId ?? null)
}

function compatible(left: Group, right: Group): boolean {
  if (hasAlbumConflict(left.person, right.person)) return false
  const space = left.positive.at(0)?.space
  const members = [...left.members, ...right.members]
  if (space === undefined || !members.every((face) => face.space === space)) return false
  const pair = { personId: left.person.id, sourceId: right.person.id }
  return independentSupport(left, right) && !sharesFrame(left, right) &&
    !members.some((face) => conflictsWithMerge(face, pair))
}

type Score = (left: Face, right: Face) => number | null

function comparison(vectors: Input['vectors']): Score {
  return (left, right) => {
    const leftVector = vectors.get(left.id)
    const rightVector = vectors.get(right.id)
    if (left.space !== right.space || !leftVector || !rightVector) return null
    return cosine(leftVector, rightVector)
  }
}

function passesSide({ from, to, others, score }: { from: Group; to: Group; others: Group[]; score: Score }): boolean {
  const competing = others.flatMap((group) => group.positive)
  return from.positive.every((face) => {
    let weakest = 1
    for (const ref of to.positive) {
      const value = score(face, ref)
      if (value === null || value < peoplePolicy().merge) return false
      weakest = Math.min(weakest, value)
    }
    const alternatives = [...competing, ...to.negative, ...from.negative]
    return alternatives.every((ref) => {
      if (ref.space !== face.space) return true
      const value = score(face, ref)
      return value !== null && weakest - value >= peoplePolicy().margin
    })
  })
}

function coherent(group: Group, score: Score): boolean {
  return group.positive.every((face, index) => group.positive.slice(index + 1)
    .every((other) => (score(face, other) ?? -1) >= peoplePolicy().merge))
}

function findPartner(target: Group, { groups, score }: { groups: Group[]; score: Score }): Group | undefined {
  if (!coherent(target, score)) return
  const eligible = groups.filter((other) => {
    if (target === other || !compatible(target, other) || !coherent(other, score)) return false
    const others = groups.filter((group) => group !== target && group !== other)
    return passesSide({ from: target, to: other, others, score }) && passesSide({ from: other, to: target, others, score })
  })
  return eligible.length === 1 ? eligible[0] : undefined
}

function scopedProposal(book: Book, input: Input) {
  const groups = evidence(book, input)
  const target = groups.find((group) => group.person.id === input.target)
  if (!target) return
  const partner = findPartner(target, { groups, score: comparison(input.vectors) })
  if (!partner || (input.mergePeers && !input.mergePeers.has(partner.person.id))) return
  const left = target.person.id
  const right = partner.person.id
  const [personId, sourceId] = left < right ? [left, right] : [right, left]
  return { personId, sourceId, needsReview: needsIdentityReview(target.person, partner.person) }
}

function bookProfile(book: Book) {
  const faces = Object.values(book.faces).filter((face) => !face.ignored)
  const profileId = faces.at(0)?.space
  if (profileId !== undefined && peoplePolicyVersion(profileId) !== undefined &&
    faces.every(face => face.space === profileId)) return profileId
}

export function proposeMerge(book: Book, input: Input) {
  if (!input.complete) return
  const profileId = bookProfile(book)
  if (profileId === undefined) return
  const dimension = getProfile(profileId)?.dimension
  if (dimension === undefined) return
  const vectors = new Map<string, number[]>()
  for (const [id, value] of input.vectors) {
    if (!Object.hasOwn(book.faces, id)) return
    const face = book.faces[id]
    if (face.ignored === true) continue
    if (!matchingVector(value, dimension)) return
    vectors.set(id, value)
  }
  return withPeoplePolicy(profileId, () => scopedProposal(book, { ...input, vectors }))
}

export function applyMerge(
  book: Book,
  { active, merge }: { active: ReadonlySet<string>; merge: Merge },
): Book {
  const left = getPerson(book.people, merge.personId)
  const right = getPerson(book.people, merge.sourceId)
  if (bookProfile(book) === undefined || !left || !right || needsIdentityReview(left, right))
    throw new Error('People grouping requires review or has an invalid scope.')
  const result = new ActionBook(book, active)
  mergePeople(result, merge)
  const canonical = result.mutablePerson(merge.personId)
  if (canonical.provisional) canonical.provisional = false
  return result.result()
}

export function autoMerge(book: Book, input: Input): ({ book: Book } & Merge) | undefined {
  const merge = proposeMerge(book, input)
  if (!merge || merge.needsReview) return
  return { book: applyMerge(book, { active: input.active, merge }), personId: merge.personId, sourceId: merge.sourceId }
}
