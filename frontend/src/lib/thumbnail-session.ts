import { clearPeopleThumbnails, clearThumbnails, invalidatePeopleThumbnail, invalidateThumbnail } from './thumbnail-cache'
import { clearMediumImages, invalidateMediumImage } from './medium-cache'
import { clearThumbnailPresentations } from './thumbnail-presentation'
import { discardStoredThumbnails, thumbnailBinding } from './thumbnail-database'
import { bindThumbnailSession } from './thumbnail-policy'
import { getSessionId, isSessionStorageChange, onSessionChange } from './auth'

let channel: BroadcastChannel | undefined
export const peopleInvalidatedEvent = '9drive:people-invalidated'

type PeopleChange = { ids?: string[] }
type SealedChange = { type: 'people-sealed'; iv: number[]; ciphertext: number[] }
const IV_BYTES = 12
const MAX_CIPHERTEXT_BYTES = 65536
const MAX_BYTE = 255

async function sessionKey(session: string) {
  const material = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`9drive:people-invalidation:${session}`))
  return await crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function broadcastPeopleChange(change: PeopleChange) {
  const session = getSessionId()
  const target = channel
  if (session === null || session === '' || target === undefined) return
  try {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sessionKey(session), new TextEncoder().encode(JSON.stringify(change)))
    if (getSessionId() === session && channel === target) target.postMessage({ type: 'people-sealed', iv: [...iv], ciphertext: [...new Uint8Array(ciphertext)] } satisfies SealedChange)
  } catch {
    // WHY: A broad invalidation is safer than losing withdrawal notifications; never send face IDs in plaintext.
    if (getSessionId() === session && channel === target) target.postMessage('people-access-changed')
  }
}

function validSealedChange(value: unknown): value is SealedChange {
  if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'people-sealed' || !('iv' in value) || !('ciphertext' in value)) return false
  return isByteArray(value.iv, IV_BYTES) && value.iv.length === IV_BYTES && isByteArray(value.ciphertext, MAX_CIPHERTEXT_BYTES)
}

function isByteArray(value: unknown, limit: number): value is number[] {
  return Array.isArray(value) && value.length <= limit && value.every(isByte)
}

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_BYTE
}

function applyPeopleChange(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return
  const ids: unknown = 'ids' in value ? value.ids : undefined
  if (ids !== undefined && (!Array.isArray(ids) || !ids.every(id => typeof id === 'string'))) return
  if (ids) ids.forEach(invalidatePeopleThumbnail)
  else clearPeopleThumbnails()
  window.dispatchEvent(new window.CustomEvent(peopleInvalidatedEvent, { detail: { ids, remote: true } }))
}

async function receivePeopleChange(message: SealedChange) {
  const session = getSessionId()
  if (session === null || session === '' || typeof crypto === 'undefined') return
  try {
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(message.iv) }, await sessionKey(session), new Uint8Array(message.ciphertext))
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (getSessionId() === session) applyPeopleChange(value)
  } catch { /* WHY: Invalid messages and messages from another session must be ignored. */ }
}

export function discardPeopleThumbnails(ids?: readonly string[]) {
  if (ids) ids.forEach(invalidatePeopleThumbnail)
  else clearPeopleThumbnails()
  void broadcastPeopleChange(ids ? { ids: [...ids] } : {})
  if (ids) window.dispatchEvent(new window.CustomEvent(peopleInvalidatedEvent, { detail: { ids, remote: false } }))
}

// WHY: Broadcast only invalidation, never credentials, paths or IDs; other tabs re-read their listings for removed tiles.
export function discardThumbnails(ids?: readonly string[]) {
  void discardStoredThumbnails(ids)
  if (ids) {
    ids.forEach(id => { invalidateThumbnail(id); invalidateMediumImage(id) })
    clearThumbnailPresentations(ids)
    clearPeopleThumbnails()
  } else clearMediaCaches()
  channel?.postMessage('library-changed')
}

function clearMediaCaches() {
  clearThumbnails()
  clearMediumImages()
  clearThumbnailPresentations()
  clearPeopleThumbnails()
}

export function watchThumbnailSession() {
  bindThumbnailSession()
  let binding = thumbnailBinding()
  if (binding === undefined) void discardStoredThumbnails()
  const unsubscribe = onSessionChange(() => {
    clearMediaCaches()
    const next = thumbnailBinding()
    if (next !== binding) void discardStoredThumbnails()
    binding = next
    bindThumbnailSession()
  })
  function storage(event: StorageEvent) {
    if (event.storageArea !== localStorage || !isSessionStorageChange(event.key)) return
    clearMediaCaches()
    if (thumbnailBinding() === undefined) void discardStoredThumbnails()
    window.location.reload()
  }
  function restore(event: PageTransitionEvent) {
    // WHY: A frozen document can miss session changes while in the back/forward cache.
    if (event.persisted) window.location.reload()
  }
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('9drive:thumbnail-invalidation')
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const { data } = event
      if (data === 'people-access-changed') {
        clearPeopleThumbnails()
        window.dispatchEvent(new window.CustomEvent(peopleInvalidatedEvent, { detail: { remote: true } }))
        return
      }
      if (validSealedChange(data)) {
        void receivePeopleChange(data)
        return
      }
      if (data !== 'library-changed') return
      clearMediaCaches()
      window.dispatchEvent(new Event('9drive:library-invalidated'))
    }
  }
  window.addEventListener('storage', storage)
  window.addEventListener('pagehide', clearMediaCaches)
  window.addEventListener('pageshow', restore)
  return () => {
    unsubscribe()
    channel?.close()
    channel = undefined
    window.removeEventListener('storage', storage)
    window.removeEventListener('pagehide', clearMediaCaches)
    window.removeEventListener('pageshow', restore)
    clearMediaCaches()
  }
}
