import { randomUUID } from 'node:crypto'
import { groupingContract } from '../people-remote-contract.js'
import { centroid, dot, entry, LINKAGE_THRESHOLD, type Join, type LinkageRequest } from './linkage.js'
import { coVisible, getFace } from './match-evidence.js'
import { isIndependent, quality, representatives } from './representatives.js'
import { peoplePolicy } from './policy.js'
import type { Book, Face, Person } from './types.js'

const REVIEW_THRESHOLD = 0.36
const ROUNDING = 1e-10
const MIN_GROUP = 2
const FULL_GROUP = 3

type Group = { person?: Person; members: Face[]; refs: Face[] }
type Plan = { groups: Group[]; request: LinkageRequest }

function groupsFor(book: Book) {
  const groups: Group[] = []
  const faces = Object.values(book.faces).filter(face => face.ignored !== true)
    .sort((first, other) => first.id.localeCompare(other.id))
  for (const person of Object.values(book.people)) {
    if (person.hidden) continue
    const members = faces.filter(face => face.personId === person.id)
    const { positive } = representatives(members.filter(face => face.sampleIndex === undefined), person.id)
    if (positive.length) groups.push({ person, members, refs: positive })
  }
  for (const face of faces.filter(item => item.sampleIndex === undefined)) {
    if (face.personId !== null || face.skipped || face.confirmed || face.rejected.length) continue
    if (quality(face) >= peoplePolicy().minimumQuality) groups.push({ members: [face], refs: [face] })
  }
  return groups
}

export function linkageWork(book: Book, batchIds: readonly string[]): string[] | undefined {
  const targets = groupsFor(book).filter(group => group.person === undefined)
    .flatMap(group => group.members.map(face => face.id))
  const eligible = new Set(targets)
  const hasExcludedTarget = batchIds.some(id => {
    const face = getFace(book.faces, id)
    return face !== undefined && face.ignored !== true && face.sampleIndex === undefined &&
      face.personId === null && !eligible.has(id)
  })
  if (hasExcludedTarget || !batchIds.some(id => eligible.has(id))) return
  return targets
}

function conflicts(first: Group, other: Group) {
  return first.members.some(left => left.ignored !== true && other.members.some(right =>
    right.ignored !== true && coVisible(left, right)))
}

function cannotLink(groups: Group[]) {
  const files = new Map<string, Set<number>>()
  const blocked: Join[] = []
  for (const [index, group] of groups.entries()) {
    const others = new Set<number>()
    for (const { fileId } of group.members) {
      const seen = files.get(fileId) ?? new Set<number>()
      for (const id of seen) if (id !== index) others.add(id)
      files.set(fileId, seen.add(index))
    }
    for (const id of others) if (conflicts(group, entry(groups, id))) blocked.push([id, index])
  }
  return blocked
}

export function linkagePlan(book: Book, { profileId, vectors }: { profileId: string; vectors: Map<string, number[]> }): Plan {
  const groups = groupsFor(book)
  const nodes = groups.map(group => ({ fixed: !!group.person, vectors: group.refs.map(face => {
    const vector = vectors.get(face.id)
    if (!vector || face.space !== profileId) throw new Error('Missing scoped vector')
    return vector
  }) }))
  return { groups, request: { scope: { ...groupingContract(profileId), snapshot: randomUUID() }, nodes, blocked: cannotLink(groups) } }
}

type Cluster = Group & { center: Float64Array }
function assertJoin(first: Cluster, other: Cluster) {
  if ([...first.members, ...other.members].some(face => face.ignored === true) ||
      (first.person && other.person) || conflicts(first, other)) throw new Error('Forbidden linkage')
}

function replay({ groups, request }: Plan, joins: Join[]) {
  const live = new Map<number, Cluster>()
  groups.forEach((group, pos) => live.set(pos, { ...group, center: centroid(entry(request.nodes, pos).vectors) }))
  let ceiling = Infinity
  for (const [pos, peer] of joins) {
    const first = live.get(pos), other = live.get(peer)
    if (!first || !other || pos === peer) throw new Error('Invalid linkage index')
    assertJoin(first, other)
    const score = dot(first.center, other.center)
    if (!(score >= LINKAGE_THRESHOLD - ROUNDING && score <= ceiling + ROUNDING)) throw new Error('Invalid linkage score')
    ceiling = score
    const refs = [...first.refs, ...other.refs]
    const center = first.center.map((value, component) => (value * first.refs.length + entry(other.center, component) * other.refs.length) / refs.length)
    live.set(pos, { center, refs, person: first.person ?? other.person, members: [...first.members, ...other.members] })
    live.delete(peer)
  }
  return [...live.values()]
}

function independent(refs: Face[]) {
  const seeds: Face[] = []
  for (const ref of refs) {
    if (seeds.every(other => isIndependent(ref, other))) seeds.push(ref)
    if (seeds.length === FULL_GROUP) break
  }
  return seeds.length
}

function publish(book: Book, { group, count }: { group: Cluster; count: number }): Person {
  const person = group.person ?? { id: randomUUID(), name: null, hidden: false, coverId: null, provisional: true }
  const provisional = !!person.provisional && count < FULL_GROUP
  book.people[person.id] = { ...person, provisional }
  for (const face of group.members) {
    if (face.personId !== null) continue
    book.faces[face.id] = { ...face, personId: person.id, core: !group.person || !!group.person.provisional,
      suggestion: null, alternative: null }
  }
  return book.people[person.id]
}

function suggest(book: Book, { group, known }: { group: Cluster; known: Cluster[] }) {
  const choices = known.flatMap(other => {
    if (!other.person || other.person.provisional || conflicts(group, other)) return []
    const score = dot(group.center, other.center)
    return score >= REVIEW_THRESHOLD ? [{ score, id: other.person.id }] : []
  }).sort((first, other) => other.score - first.score)
  const best = choices.at(0), second = choices.at(1)
  if (!best || !second || best.score - second.score >= peoplePolicy().margin) return
  for (const face of group.members) book.faces[face.id] = { ...face, suggestion: best.id, alternative: second.id }
}

export function applyLinkage(before: Book, { plan, joins }: { plan: Plan; joins: Join[] }): Book {
  if (plan.groups.some(group => group.members.some(face => before.faces[face.id].ignored === true))) {
    throw new Error('Ignored face in linkage plan')
  }
  const book = { people: { ...before.people }, faces: { ...before.faces } }
  const known: Cluster[] = [], pending: Cluster[] = []
  for (const group of replay(plan, joins)) {
    const count = independent(group.refs)
    if (group.person || count >= MIN_GROUP) {
      group.person = publish(book, { group, count })
      known.push(group)
    } else pending.push(group)
  }
  for (const group of pending) suggest(book, { group, known })
  return book
}
