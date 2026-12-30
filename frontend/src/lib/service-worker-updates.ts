// WHY: registerType autoUpdate only helps once the browser fetches a new /sw.js.
// WHY: The injected /registerSW.js registers once at load and that check may be
// WHY: answered from the HTTP cache, so a long-lived tab or PWA window keeps
// WHY: serving the precached shell. Re-check /sw.js bypassing the HTTP cache on
// WHY: an interval and on visibility return; the generated worker skipWaits and
// WHY: claims clients, so reload once it controls this page.

export const UPDATE_INTERVAL_MS = 3600000
export const MIN_RELOAD_INTERVAL_MS = 60000
export const RELOAD_GUARD_KEY = '9drive:pwa-reloaded-at'

export function shouldReloadForUpdate(now: number, lastReload: number | null): boolean {
  // WHY: A worker that never stabilises must not spin the page in reloads.
  if (lastReload === null || !Number.isFinite(lastReload)) return true
  return now - lastReload >= MIN_RELOAD_INTERVAL_MS
}

function noop() {
  // WHY: Callers always invoke the returned stopper, even without a worker.
}

function defaultStorage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

function isControlled(container: ServiceWorkerContainer): boolean {
  try {
    return container.controller !== null
  } catch {
    return false
  }
}

function readLastReload(storage: Storage | undefined): number | null {
  try {
    const stored = storage?.getItem(RELOAD_GUARD_KEY)
    if (stored === null || stored === undefined) return null
    const parsed = Number(stored)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

function rememberReload(storage: Storage | undefined, at: number): void {
  try {
    storage?.setItem(RELOAD_GUARD_KEY, String(at))
  } catch {
    // WHY: Storage can be unavailable (private mode); reload this once anyway.
  }
}

function scheduleChecks({
  check,
  documentRef,
  setIntervalFn,
  clearIntervalFn,
}: {
  check: () => Promise<void>
  documentRef: Document
  setIntervalFn: typeof setInterval
  clearIntervalFn: typeof clearInterval
}): () => void {
  const onVisible = () => {
    if (documentRef.visibilityState === 'visible') void check()
  }
  documentRef.addEventListener('visibilitychange', onVisible)
  const timer = setIntervalFn(() => {
    void check()
  }, UPDATE_INTERVAL_MS)
  void check()
  return () => {
    clearIntervalFn(timer)
    documentRef.removeEventListener('visibilitychange', onVisible)
  }
}

type WatchOptions = {
  storage?: Storage | undefined
  reload?: () => void
  now?: () => number
  container?: ServiceWorkerContainer | undefined
  documentRef?: Document
  setIntervalFn?: typeof setInterval
  clearIntervalFn?: typeof clearInterval
}

type ResolvedWatchOptions = Required<Omit<WatchOptions, 'container' | 'storage'>> &
  Pick<WatchOptions, 'container' | 'storage'>

function resolveWatchOptions(options: WatchOptions): ResolvedWatchOptions {
  return {
    storage: options.storage ?? defaultStorage(),
    reload: options.reload ?? (() => location.reload()),
    now: options.now ?? (() => Date.now()),
    container: options.container ?? ('serviceWorker' in navigator ? navigator.serviceWorker : undefined),
    documentRef: options.documentRef ?? document,
    setIntervalFn: options.setIntervalFn ?? setInterval,
    clearIntervalFn: options.clearIntervalFn ?? clearInterval,
  }
}

export function watchServiceWorkerUpdates(
  registration: PromiseLike<ServiceWorkerRegistration>,
  options: WatchOptions = {},
): () => void {
  const { storage, reload, now, container, documentRef, setIntervalFn, clearIntervalFn } =
    resolveWatchOptions(options)
  if (!container) return noop

  let stopped = false
  // WHY: Only an update replacing the worker serving this page may reload it.
  // WHY: The first install claiming an uncontrolled page arms the reload for
  // WHY: later updates instead of reloading this uncontrolled page right away.
  let reloadArmed = isControlled(container)
  // WHY: Tabs share one origin guard, so a deferred tab retries on its next check.
  // WHY: That keeps it from staying on the old shell forever.
  let pendingReload = false

  const maybeReload = () => {
    if (stopped) return
    if (!reloadArmed) {
      reloadArmed = true
      return
    }
    const at = now()
    if (!shouldReloadForUpdate(at, readLastReload(storage))) {
      pendingReload = true
      return
    }
    pendingReload = false
    rememberReload(storage, at)
    reload()
  }

  const check = async () => {
    if (stopped) return
    try {
      const worker = await registration
      await worker.update()
    } catch {
      // WHY: A failed check (offline, server restart) retries on the next tick.
    }
    if (pendingReload) maybeReload()
  }

  container.addEventListener('controllerchange', maybeReload)
  const stopChecks = scheduleChecks({ check, documentRef, setIntervalFn, clearIntervalFn })

  return () => {
    stopped = true
    container.removeEventListener('controllerchange', maybeReload)
    stopChecks()
  }
}

export function registerServiceWorker(): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return noop
  try {
    const registration = navigator.serviceWorker.register('/sw.js', {
      scope: '/',
      // WHY: Without this the browser may answer the /sw.js update check from its
      // WHY: HTTP cache and never notice a new deploy.
      updateViaCache: 'none',
    })
    return watchServiceWorkerUpdates(registration)
  } catch {
    return noop
  }
}
