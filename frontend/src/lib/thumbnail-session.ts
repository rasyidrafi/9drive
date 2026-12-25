import { clearThumbnails, invalidateThumbnail } from './thumbnail-cache'
import { bindThumbnailSession } from './thumbnail-policy'
import { isSessionStorageChange, onSessionChange } from './auth'

let channel: BroadcastChannel | undefined

// Never send credentials, paths or file IDs to other tabs. Re-read the
// current listing in those tabs since a visible tile may have disappeared.
export function discardThumbnails(ids?: readonly string[]) {
  if (ids) ids.forEach(invalidateThumbnail)
  else clearThumbnails()
  channel?.postMessage('library-changed')
}

export function watchThumbnailSession() {
  bindThumbnailSession()
  const unsubscribe = onSessionChange(() => {
    clearThumbnails()
    bindThumbnailSession()
  })
  function storage(event: StorageEvent) {
    if (event.storageArea !== localStorage || !isSessionStorageChange(event.key)) return
    clearThumbnails()
    window.location.reload()
  }
  function restore(event: PageTransitionEvent) {
    // A frozen document can miss session changes while in the back/forward cache.
    if (event.persisted) window.location.reload()
  }
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('9drive:thumbnail-invalidation')
    channel.onmessage = ({ data }) => {
      if (data !== 'library-changed') return
      clearThumbnails()
      window.dispatchEvent(new Event('9drive:library-invalidated'))
    }
  }
  window.addEventListener('storage', storage)
  window.addEventListener('pagehide', clearThumbnails)
  window.addEventListener('pageshow', restore)
  return () => {
    unsubscribe()
    channel?.close()
    channel = undefined
    window.removeEventListener('storage', storage)
    window.removeEventListener('pagehide', clearThumbnails)
    window.removeEventListener('pageshow', restore)
    clearThumbnails()
  }
}
