import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { type TilePriority, watchThumbnailTile } from './private-thumbnail-observation'

type TileDisplay = {
  pending(): void
  show(url: string, warm: boolean): void
  fail(): void
  invalidate(): void
}

export type ThumbnailAcquire = (path: string, priority: TilePriority) => ThumbnailLease

export class ThumbnailTileLease {
  private active = true
  private failed = false
  private invalidated = false
  private lease: ThumbnailLease | undefined
  private priority: TilePriority | null = null

  private readonly path: string
  private readonly display: TileDisplay
  private readonly customAcquire: ThumbnailAcquire | undefined

  constructor(path: string, display: TileDisplay, customAcquire?: ThumbnailAcquire) {
    this.path = path
    this.display = display
    this.customAcquire = customAcquire
  }

  get isInvalidated() {
    return this.invalidated
  }

  watch(element: Element) {
    const stopWatching = watchThumbnailTile(element, {
      path: this.path,
      acquire: (priority) => this.acquire(priority),
      visible: () => this.activate(),
      near: (inside) => {
        if (!this.active || this.failed) return
        if (inside) this.acquire('prefetch')
        else if (this.lease) this.release()
      },
    })
    return () => {
      this.active = false
      stopWatching?.()
      this.release(false)
    }
  }

  fail(site = '?') {
    if (!this.active || this.failed) return
    console.warn(`THUMB-FAIL fail() site=${site}`)
    this.failed = true
    this.release(false)
    this.display.fail()
  }

  private release(updateState = true) {
    const current = this.lease
    this.lease = undefined
    this.priority = null
    current?.release()
    if (updateState && this.active) this.display.pending()
  }

  private acquire(priority: TilePriority) {
    if (!this.active || this.failed || this.lease) return
    const next = this.customAcquire
      ? this.customAcquire(this.path, priority)
      : acquireThumbnail(this.path, priority)
    this.lease = next
    this.priority = priority
    const url = next.url
    const warm = url !== null && url !== ''
    if (warm) this.display.show(url, true)
    void next.invalidated.then(() => {
      if (!this.active || this.failed || this.lease !== next) return
      /* WHY: Cache clears, listing updates and superseded entries dispose
       * live leases without invalidating the file itself. Genuine failures
       * arrive through ready rejection first and set failed, so re-acquire
       * here instead of leaving a mounted tile on permanent artwork. */
      console.warn('THUMB-FAIL invalidated-retry')
      const retryPriority = this.priority ?? 'visible'
      this.release(false)
      this.display.pending()
      this.acquire(retryPriority)
    })
    void next.ready.then(
      (resolved) => {
        if (!this.active || this.failed || this.lease !== next) return
        if (next.url !== resolved) return
        if (!warm) this.display.show(resolved, false)
      },
      (error: unknown) => {
        if (!this.active || this.failed || this.lease !== next) return
        // WHY: Aborted acquisitions are retried by the invalidated handler.
        console.warn('THUMB-FAIL ready-reject', String(error instanceof Error ? error.name : undefined), String(error instanceof Error ? error.message : undefined), String(typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined))
        if (error instanceof DOMException && error.name === 'AbortError') return
        this.fail('ready')
      },
    )
  }

  private activate() {
    if (!this.active || this.failed) return
    const lease = this.lease
    if (!lease) {
      this.acquire('visible')
      return
    }
    if (this.priority !== 'visible') {
      this.priority = 'visible'
      lease.promote()
    }
  }
}
