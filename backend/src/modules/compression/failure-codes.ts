const FAILURE_CODES = ['INVALID_JOB', 'INVALID_OUTPUT', 'INPUT_UNAVAILABLE', 'OUTPUT_FAILED', 'INSUFFICIENT_DISK_SPACE', 'WORKER_CAPACITY', 'WORKER_FAILED'] as const

export type CompressionFailureCode = typeof FAILURE_CODES[number]

export { FAILURE_CODES }

export function isFailureCode(value: unknown): value is CompressionFailureCode {
  return typeof value === 'string' && (FAILURE_CODES as readonly string[]).includes(value)
}

// WHY: The review-clip byte bound is shared by the worker client (pre-flight) and the API clip planner; both enforce it before any S3 traffic.
export const clipLimit = 4_194_304
const CLIP_MIN_BYTES = 32
const FTYP_OFFSET = 4
const FTYP = 'ftyp'

export function isClipBytes(bytes: unknown): bytes is Buffer {
  return Buffer.isBuffer(bytes) && bytes.length >= CLIP_MIN_BYTES && bytes.length <= clipLimit &&
    bytes.toString('latin1', FTYP_OFFSET, FTYP_OFFSET + FTYP.length) === FTYP
}
