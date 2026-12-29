import type { ConnectedAccount, File } from '@prisma/client'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'

export type SourceFile = File & { connectedAccount: ConnectedAccount }
export type SourceRange = { total: bigint; length: bigint; signal: AbortSignal }

export function changed(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'RENDITION_SOURCE_CHANGED', 'The source file is unavailable or has changed.')
}

export function unavailable(): HttpError {
  return new HttpError(HTTP.BAD_GATEWAY, 'RENDITION_SOURCE_UNAVAILABLE', 'Could not inspect the source file.')
}

export function abortFailure(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('Source inspection was cancelled.')
}

export function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortFailure(signal)
}

// WHY: Provider setup and metadata inspection cannot all be cancelled. Do not let
// WHY: one hold inspection past the caller's deadline; close a resource that arrives late.
export function abortable<T>(signal: AbortSignal, { work, onLate }: { work: () => Promise<T>; onLate?: (value: T) => void }): Promise<T> {
  if (signal.aborted) return Promise.reject(abortFailure(signal))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (complete: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      complete()
    }
    const onAbort = () => finish(() => reject(abortFailure(signal)))
    signal.addEventListener('abort', onAbort, { once: true })
    let pending: Promise<T>
    try {
      pending = Promise.resolve(work())
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error('Source inspection failed.', { cause: error })))
      return
    }
    void pending.then(value => {
      if (settled) {
        onLate?.(value)
        return
      }
      finish(() => resolve(value))
    }).catch((error: unknown) => {
      finish(() => reject(error instanceof Error ? error : new Error('Source inspection failed.', { cause: error })))
    })
  })
}
