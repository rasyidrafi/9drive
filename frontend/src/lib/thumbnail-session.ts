import { clearPeopleThumbnails, clearThumbnails, invalidateThumbnail } from './thumbnail-cache'
import { clearMediumImages, invalidateMediumImage } from './medium-cache'
import { clearThumbnailPresentations } from './thumbnail-presentation'
import { discardStoredThumbnails, thumbnailBinding } from './thumbnail-database'
import { bindThumbnailSession } from './thumbnail-policy'
import { isSessionStorageChange, onSessionChange } from './auth'

let channel: BroadcastChannel | undefined
export const peopleInvalidatedEvent = '9drive:people-invalidated'

export function discardPeopleThumbnails() {
  clearPeopleThumbnails()
  channel?.postMessage('people-changed')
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
    channel.onmessage = ({ data }) => {
      if (data === 'people-changed') {
        clearPeopleThumbnails()
        window.dispatchEvent(new window.Event(peopleInvalidatedEvent))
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
