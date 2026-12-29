import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { unavailable } from './still-preview-source.js'

export type Flight<T> = {
  readonly promise: Promise<T>
  readonly controller: AbortController
  consumers: number
  settled: boolean
  committing: boolean
}

type FlightOptions<T> = {
  map: Map<string, Flight<T>>
  key: string
  limit: number
  produce: (workSignal: AbortSignal, beginCommit: () => void) => Promise<T>
  callerSignal?: AbortSignal
  overflow?: () => Error
}

function busy() {
  return new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
}

function watchFlight<T>({ entry, signal }: { entry: Flight<T>; signal?: AbortSignal }): Promise<T> {
  entry.consumers += 1
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const finish = () => {
      finished = true
      signal?.removeEventListener('abort', onAbort)
      entry.consumers -= 1
      if (entry.consumers === 0 && !entry.settled && !entry.committing) entry.controller.abort()
    }
    const onAbort = () => {
      if (finished) return
      finish()
      reject(unavailable())
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      (value) => {
        if (finished) return
        finish()
        resolve(value)
      },
      (error: unknown) => {
        if (finished) return
        finish()
        reject(error instanceof Error ? error : unavailable())
      },
    )
  })
}

function startFlight<T>({ map, key, produce }: FlightOptions<T>): Flight<T> {
  const controller = new AbortController()
  const entry: Flight<T> = {
    controller,
    consumers: 0,
    settled: false,
    committing: false,
    promise: Promise.resolve().then(() => produce(controller.signal, () => {
      controller.signal.throwIfAborted()
      // WHY: Once an atomic write may commit, let reconnecting callers join it.
      entry.committing = true
    })),
  }
  const done = () => {
    entry.settled = true
    if (map.get(key) === entry) map.delete(key)
  }
  void entry.promise.then(done, done)
  controller.signal.addEventListener('abort', () => {
    if (map.get(key) === entry) map.delete(key)
  }, { once: true })
  map.set(key, entry)
  return entry
}

export function coalesceFlight<T>(options: FlightOptions<T>): Promise<T> {
  const existing = options.map.get(options.key)
  if (existing) return watchFlight({ entry: existing, signal: options.callerSignal })
  if (options.map.size >= options.limit) throw (options.overflow ?? busy)()
  return watchFlight({ entry: startFlight(options), signal: options.callerSignal })
}

