import { aborted, type ThumbnailLease } from './thumbnail-cache-leases'
import type { ThumbnailPriority } from './thumbnail-scheduler'

// WHY: Preserve the lease contract while an authorization batch is in flight. A released tile
// WHY: must not start a download, retain a URL or cancel the other tiles in its batch.
export function pendingThumbnail(priority: ThumbnailPriority) {
  let active = true
  let inner: ThumbnailLease | undefined
  let invalidate!: () => void
  const invalidated = new Promise<void>(resolve => { invalidate = resolve })
  let accept!: (url: string) => void
  let decline!: (reason: unknown) => void
  const ready = new Promise<string>((resolve, reject) => { accept = resolve; decline = reject })
  void ready.catch(() => undefined)
  const controller = new AbortController()
  function release() {
    if (!active) return
    active = false
    controller.abort()
    inner?.release()
    decline(aborted())
  }
  const lease: ThumbnailLease = {
    ready, invalidated, release,
    get url() { return active ? inner?.url ?? null : null },
    promote() { priority = 'visible'; inner?.promote() },
  }
  return {
    lease, signal: controller.signal,
    get priority() { return priority },
    attach(next: ThumbnailLease) {
      if (!active) { next.release(); return }
      inner = next
      void next.ready.then(accept, decline)
      void next.invalidated.then(invalidate)
    },
    fail(reason: unknown) {
      if (!active) return
      decline(reason)
      invalidate()
      release()
    },
  }
}
