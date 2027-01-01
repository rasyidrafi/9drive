import { aborted, type ThumbnailLease } from './thumbnail-cache-leases'
import type { ThumbnailPriority } from './thumbnail-scheduler'

// WHY: Preserve the lease contract while an authorization batch is in flight. A released tile
// WHY: must not start a download, retain a URL or cancel the other tiles in its batch.
export function pendingThumbnail(priority: ThumbnailPriority) {
  let active = true
  let settled = false
  let terminal = false
  let inner: ThumbnailLease | undefined
  let settleInvalidated!: () => void
  const invalidated = new Promise<void>(resolve => { settleInvalidated = resolve })
  let accept!: (url: string) => void
  let decline!: (reason: unknown) => void
  const ready = new Promise<string>((resolve, reject) => { accept = resolve; decline = reject })
  void ready.catch(() => undefined)
  const controller = new AbortController()
  function resolveReady(url: string) {
    if (settled || !active) return
    settled = true
    accept(url)
  }
  function rejectReady(reason: unknown) {
    if (settled) return
    settled = true
    decline(reason)
  }
  function release() {
    if (!active) return
    active = false
    controller.abort()
    inner?.release()
    rejectReady(aborted())
  }
  const lease: ThumbnailLease = {
    ready, invalidated, release,
    get terminal() { return terminal },
    get url() { return active ? inner?.url ?? null : null },
    promote() { priority = 'visible'; inner?.promote() },
  }
  return {
    lease, signal: controller.signal,
    get priority() { return priority },
    attach(next: ThumbnailLease) {
      if (!active) { next.release(); return }
      inner = next
      void next.ready.then(resolveReady, rejectReady)
      void next.invalidated.then(() => { if (active) settleInvalidated() })
    },
    /* WHY: Refusals and request failures happen before a live lease exists. They
     * are terminal; retrying them can loop forever without a session or feature. */
    fail(reason: unknown) {
      if (!active) return
      terminal = true
      rejectReady(reason)
      settleInvalidated()
      release()
    },
    /* WHY: Only cache/list/session invalidations of a live lease are retryable. */
    invalidate(reason: unknown = aborted()) {
      if (!active) return
      rejectReady(reason)
      settleInvalidated()
      release()
    },
  }
}
