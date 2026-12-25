// Type-only import: worker execution does not load backend DB/provider modules.
export type { MediaClaim, MediaTask as ThumbnailTask } from '../media/types.js'

export type WorkerFailureCode =
  | 'INVALID_JOB' | 'UNSUPPORTED_PROFILE' | 'UNSUPPORTED_MEDIA'
  | 'INPUT_TOO_LARGE' | 'INPUT_UNAVAILABLE' | 'RENDER_FAILED'
  | 'OUTPUT_TOO_LARGE' | 'RESULT_FAILED' | 'LEASE_LOST'

// Messages and codes are deliberately static: neither source bytes, server
// responses nor credentials should ever be included in logs or failure reports.
export class MediaWorkerError extends Error {
  constructor(public readonly code: WorkerFailureCode) {
    super(code)
  }
}
