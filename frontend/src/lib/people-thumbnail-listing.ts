import { thumbnailBinding } from './thumbnail-database'
import { faceKey, isFaceGrant, type FaceIdentity, type ReadyFaceGrant } from './people-thumbnail-contract'

const lifetimeMs = 5000
const maxEntries = 1000
type Ticket = { binding: string; sequence: number; epoch: number; expires: number }
let sequence = 0
let epoch = 0
let binding: string | undefined
const grants = new Map<string, { grant: ReadyFaceGrant; expires: number }>()
const seen = new Map<string, number>()
const families = new Map<string, number>()
function family(face: FaceIdentity) { return JSON.stringify([face.id, face.ignored]) }

function syncBinding() {
  const current = thumbnailBinding()
  if (current !== binding) { binding = current; grants.clear(); seen.clear(); families.clear(); epoch++ }
  return current
}

export function beginPeopleThumbnailListing(): Ticket | undefined {
  const current = syncBinding()
  if (current === undefined) return
  return { binding: current, sequence: ++sequence, epoch, expires: Date.now() + lifetimeMs }
}

function validateListingGrants(values: unknown, allowed: readonly FaceIdentity[]): ReadyFaceGrant[] {
  if (values === undefined) return []
  if (!Array.isArray(values)) throw new Error('Invalid People thumbnail grants')
  const allowedFaces = new Set(allowed.map(faceKey))
  const unique = new Set<string>()
  const output: ReadyFaceGrant[] = []
  for (const value of values as unknown[]) {
    if (!isFaceGrant(value) || value.state !== 'ready' || !('local' in value) || !allowedFaces.has(faceKey(value))) throw new Error('Invalid People thumbnail grant')
    const key = faceKey(value)
    if (unique.has(key)) throw new Error('Duplicate People thumbnail grant')
    unique.add(key)
    output.push(value)
  }
  return output
}

function currentTicket(ticket: Ticket | undefined): ticket is Ticket {
  return ticket !== undefined && ticket.binding === syncBinding() && ticket.epoch === epoch && Date.now() < ticket.expires
}

function markFamilies(allowed: readonly FaceIdentity[], ticket: Ticket) {
  for (const face of allowed) {
    const familyKey = family(face)
    if ((families.get(familyKey) ?? 0) > ticket.sequence) continue
    families.set(familyKey, ticket.sequence)
    for (const [oldKey, entry] of grants) if (family(entry.grant) === familyKey) grants.delete(oldKey)
    const key = faceKey(face)
    if ((seen.get(key) ?? 0) > ticket.sequence) continue
    seen.set(key, ticket.sequence)
    grants.delete(key)
  }
}

function storeGrants(values: ReadyFaceGrant[], ticket: Ticket) {
  for (const grant of values) {
    const key = faceKey(grant)
    if (Math.max(seen.get(key) ?? 0, families.get(family(grant)) ?? 0) > ticket.sequence) continue
    seen.set(key, ticket.sequence)
    grants.set(key, { grant, expires: ticket.expires })
  }
}

export function acceptPeopleThumbnailListing(ticket: Ticket | undefined, { values, allowed }: { values: unknown; allowed: readonly FaceIdentity[] }) {
  const ready = validateListingGrants(values, allowed)
  if (!currentTicket(ticket)) return
  markFamilies(allowed, ticket)
  storeGrants(ready, ticket)
  if (seen.size > maxEntries || grants.size > maxEntries || families.size > maxEntries) { grants.clear(); seen.clear(); families.clear(); epoch++ }
}

export function takePeopleThumbnailGrant(face: FaceIdentity) {
  syncBinding()
  const key = faceKey(face)
  const item = grants.get(key)
  grants.delete(key)
  return item && Date.now() < item.expires ? item.grant : undefined
}

export function peopleThumbnailSequence(face: FaceIdentity) {
  syncBinding()
  return Math.max(seen.get(faceKey(face)) ?? 0, families.get(family(face)) ?? 0)
}

export function invalidatePeopleListingGrants(id?: string) {
  epoch++
  if (id === undefined) { grants.clear(); seen.clear(); families.clear(); return }
  for (const [key, entry] of grants) if (entry.grant.id === id) grants.delete(key)
  for (const key of [...seen.keys(), ...families.keys()]) {
    const [faceId]: unknown[] = JSON.parse(key) as unknown[]
    if (faceId === id) { seen.delete(key); families.delete(key) }
  }
}
