import { thumbnailBinding } from './thumbnail-database'
import type { ThumbnailGrant } from './thumbnail-grant'

const lifetimeMs = 5000
const maxEntries = 1000
const idPattern = /^[a-zA-Z0-9_-]{1,36}$/
const versionPattern = /^[a-f0-9]{64}$|^[a-f0-9]{64}\.[a-f0-9]{64}$/
const hex = /^[a-f0-9]{64}$/
const maxCoverBytes = 8_388_608

type LocalGrant = Extract<ThumbnailGrant, { state: 'ready' }> & { local: true }
type Ticket = { binding: string; sequence: number; epoch: number; expires: number; kind: 'files' | 'albums' }
let sequence = 0
let epoch = 0
let binding: string | undefined
const grants = new Map<string, { grant: LocalGrant | { id: string; state: 'denied' }; expires: number }>()
const seen = new Map<string, number>()

function syncBinding() {
  const current = thumbnailBinding()
  if (current !== binding) { binding = current; grants.clear(); seen.clear(); epoch++ }
  return current
}

function validIdentity(item: Partial<LocalGrant>) {
  return typeof item.id === 'string' && idPattern.test(item.id) && item.state === 'ready' && item.local === true &&
    typeof item.version === 'string' && versionPattern.test(item.version)
}

function validReceipt(item: Partial<LocalGrant>) {
  return typeof item.revision === 'string' && hex.test(item.revision) && typeof item.digest === 'string' && hex.test(item.digest) &&
    typeof item.bytes === 'number' && Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= maxCoverBytes
}

function validGrant(value: unknown): value is LocalGrant {
  if (value === null || typeof value !== 'object') return false
  if ('cached' in value || 'url' in value || 'ifMatch' in value) return false
  const item = value as Partial<LocalGrant>
  return validIdentity(item) && validReceipt(item)
}

export function beginThumbnailListing(path: string, method?: string): Ticket | undefined {
  if ((method ?? 'GET').toUpperCase() !== 'GET') return
  const kind = /^\/library\/albums(?:\?|$)/.test(path) ? 'albums' : /^\/(?:gallery|files)(?:\?|$)/.test(path) ? 'files' : undefined
  if (kind === undefined) return
  const current = syncBinding()
  if (current === undefined) return
  return { binding: current, sequence: ++sequence, epoch, expires: Date.now() + lifetimeMs, kind }
}

function listingIds(value: unknown, kind: Ticket['kind']) {
  const ids = new Set<string>()
  if (!Array.isArray(value)) return ids
  for (const file of value as unknown[]) {
    if (file === null || typeof file !== 'object') continue
    const entry = file as { id?: unknown; coverFileId?: unknown }
    const id = kind === 'albums' ? entry.coverFileId : entry.id
    if (typeof id === 'string' && idPattern.test(id)) ids.add(id)
  }
  return ids
}

function ticketIsCurrent(ticket: Ticket | undefined) {
  return ticket !== undefined && ticket.binding === syncBinding() && ticket.epoch === epoch && Date.now() < ticket.expires
}

function storeListingGrants({ ids, values, ticket }: { ids: Set<string>; values: unknown; ticket: Ticket }) {
  if (!Array.isArray(values)) return
  const processed = new Set<string>()
  for (const value of values as unknown[]) {
    if (value === null || typeof value !== 'object') continue
    const id: unknown = (value as { id?: unknown }).id
    if (typeof id !== 'string' || !ids.has(id) || seen.get(id) !== ticket.sequence) continue
    const grant = validGrant(value) && !processed.has(id) ? value : { id, state: 'denied' as const }
    processed.add(id)
    grants.delete(id)
    grants.set(id, { grant, expires: ticket.expires })
  }
}

function markListingIds(ids: Set<string>, ticket: Ticket) {
  for (const id of ids) {
    if ((seen.get(id) ?? 0) > ticket.sequence) continue
    seen.delete(id); seen.set(id, ticket.sequence)
    grants.delete(id)
  }
}

export function acceptThumbnailListing(ticket: Ticket | undefined, data: unknown) {
  if (!ticket || !ticketIsCurrent(ticket) || data === null || typeof data !== 'object') return
  const page = data as { files?: unknown; albums?: unknown; thumbnailGrants?: unknown }
  const items = ticket.kind === 'albums' ? page.albums : page.files
  if (!Array.isArray(items)) return
  const ids = listingIds(items, ticket.kind)
  markListingIds(ids, ticket)
  storeListingGrants({ ids, values: page.thumbnailGrants, ticket })
  if (seen.size > maxEntries) { seen.clear(); grants.clear(); epoch++ }
}

export function takeThumbnailListingGrant(id: string, version: string | undefined) {
  syncBinding()
  const item = grants.get(id)
  if (!item) return
  grants.delete(id)
  if (Date.now() >= item.expires) return
  if (item.grant.state === 'ready' && version !== undefined && item.grant.version !== version && !item.grant.version.startsWith(`${version}.`)) return
  return item.grant
}

export function invalidateThumbnailListingGrants(id?: string) {
  epoch++
  if (id !== undefined) { grants.delete(id); seen.delete(id) }
  else { grants.clear(); seen.clear() }
}

export function thumbnailListingSequence(id: string) {
  syncBinding()
  return seen.get(id) ?? 0
}
