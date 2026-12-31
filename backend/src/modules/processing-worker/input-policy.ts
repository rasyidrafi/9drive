import { PROCESSING_ERROR_CODES, ProcessingWorkerError } from './protocol.js'

// WHY: One disposition table: a lost lease or aborted signal abandons
// WHY: silently (the server owns the job again); all else is reported.
export type FailureDisposition = 'abandon' | 'report'

export function failureDisposition(error: unknown, signalAborted: boolean): FailureDisposition {
  if (signalAborted) return 'abandon'
  if (error instanceof ProcessingWorkerError && error.code === PROCESSING_ERROR_CODES.leaseLost) {
    return 'abandon'
  }
  return 'report'
}
