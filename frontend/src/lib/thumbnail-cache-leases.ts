export type ThumbnailLease = {
  readonly ready: Promise<string>
  readonly url: string | null
  /* WHY: Resolves if reset, invalidation, replacement or failure disposes a live
   * lease. Consumers should clear already-painted pixels as well as the URL. */
  readonly invalidated: Promise<void>
  /* WHY: A pending authorization can refuse before a live lease exists. Such a
   * terminal settlement must not be retried as if the file had been invalidated. */
  readonly terminal?: boolean
  release(): void
  promote(): void
}

type Priority = 'visible' | 'prefetch'
type SettleResult = { url: string } | { error: unknown }

export type Subscriber = {
  pending: boolean
  resolve: (url: string) => void
  reject: (error: unknown) => void
  invalidate: () => void
}

export type LeaseTarget = {
  state: 'fetching' | 'decoding' | 'ready' | 'disposed'
  priority: Priority
  job: { promote(): void } | null
  subscribers: Set<Subscriber>
  resource: { url: string } | null
}

type LeaseHooks<Target> = {
  releaseLast: (target: Target) => void
}

export function aborted(): DOMException {
  return new DOMException('Thumbnail acquisition cancelled', 'AbortError')
}

export function settleSubscriber(subscriber: Subscriber, result: SettleResult): void {
  if (!subscriber.pending) return
  subscriber.pending = false
  if ('url' in result) subscriber.resolve(result.url)
  else subscriber.reject(result.error ?? aborted())
}

export function promoteLeaseTarget(target: LeaseTarget): void {
  if (target.state !== 'fetching' || target.priority === 'visible') return
  target.priority = 'visible'
  target.job?.promote()
}

export function subscribeLease<Target extends LeaseTarget>(
  target: Target,
  hooks: LeaseHooks<Target>,
): ThumbnailLease {
  let subscriber!: Subscriber
  let invalidate!: () => void
  const invalidated = new Promise<void>((resolve) => {
    invalidate = resolve
  })
  const ready = new Promise<string>((resolve, reject) => {
    subscriber = { pending: true, resolve, reject, invalidate }
  })
  /* WHY: A lease may be released without observing ready; do not emit an unhandled
   * rejection. Callers still receive the original rejecting promise. */
  void ready.catch(() => undefined)
  target.subscribers.add(subscriber)
  if (target.state === 'ready') {
    /* WHY: Keep release/clear effective until the result is actually delivered. */
    queueMicrotask(() => {
      if (
        target.state === 'ready' &&
        target.resource !== null &&
        target.subscribers.has(subscriber)
      ) {
        settleSubscriber(subscriber, target.resource)
      }
    })
  }
  let released = false
  return {
    ready,
    invalidated,
    get url() {
      return !released && target.state === 'ready' ? (target.resource?.url ?? null) : null
    },
    release() {
      if (released) return
      released = true
      target.subscribers.delete(subscriber)
      if (subscriber.pending) settleSubscriber(subscriber, { error: aborted() })
      if (target.subscribers.size === 0 && target.state !== 'disposed') hooks.releaseLast(target)
    },
    promote() {
      if (!released) promoteLeaseTarget(target)
    },
  }
}
