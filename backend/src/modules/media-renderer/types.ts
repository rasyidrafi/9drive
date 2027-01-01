// WHY: Worker execution must not load backend DB/provider modules.
export type { MediaClaim, MediaTask as ThumbnailTask } from '../media/types.js'

export type WorkerFailureCode =
  | 'INVALID_JOB' | 'UNSUPPORTED_PROFILE' | 'UNSUPPORTED_MEDIA'
  | 'INPUT_TOO_LARGE' | 'INPUT_UNAVAILABLE' | 'RENDER_FAILED'
  | 'OUTPUT_TOO_LARGE' | 'RESULT_FAILED' | 'LEASE_LOST'

// WHY: Static codes keep source bytes, server responses and credentials out of failure reports.
export class MediaWorkerError extends Error {
  constructor(
    public readonly code: WorkerFailureCode,
    public readonly status?: number,
    public readonly permanent?: boolean,
  ) {
    super(code)
  }
}
