import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { z } from 'zod'

export const MULTIPART_CONTENT_TYPE = 'multipart/form-data'
export const RESUME_INCOMPLETE_STATUS = 308
export const SESSION_CANCELED_STATUS = 499
export const REQUEST_TIMEOUT_STATUS = 408
export const DEFAULT_CANCEL_RETRY_AFTER_SECONDS = 30
export const ZERO_BYTES = 0n
export const ONE_BYTE = 1n

const MAX_FILE_NAME_LENGTH = 255
const MAX_MIME_TYPE_LENGTH = 191
const DEFAULT_MIME_TYPE = 'application/octet-stream'
const CONTENT_RANGE_PATTERN = /^bytes\s+(\d+)-(\d+)\/(\d+)$/
const ACKNOWLEDGED_RANGE_PATTERN = /^bytes=0-(\d+)$/i
const FAILED_PROVIDER_UPLOAD_STATUSES: readonly number[] = [
  HTTP.NOT_FOUND,
  HTTP.GONE,
  SESSION_CANCELED_STATUS,
]

export type UploadMeta = {
  fieldName: string
  fileName: string
  mimeType: string
  sizeBytes: bigint
  folderId?: string
}
export type FormFields = {
  sizeBytes?: bigint
  fileName?: string
  mimeType?: string
  folderId?: string
}
export type UploadFileInfo = { filename: string; mimeType: string }
export type UploadRequestFailure = { code: string; message: string }
export type ContentRange = {
  header: string
  startByte: bigint
  endByte: bigint
  totalBytes: bigint
}
export type UploadMetaResult = { meta: UploadMeta } | { failure: UploadRequestFailure }

const batchMetaSchema = z.array(
  z.object({
    fieldName: z.string(),
    fileName: z.string(),
    mimeType: z.string(),
    sizeBytes: z
      .union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])
      .transform((value) => BigInt(value)),
    folderId: z
      .string()
      .nullish()
      .transform((value) => value ?? undefined),
  }),
)

const resumableInitSchema = z.object({
  fileName: z.string().min(1).max(MAX_FILE_NAME_LENGTH),
  mimeType: z
    .string()
    .min(1)
    .max(MAX_MIME_TYPE_LENGTH)
    .regex(/^[^\r\n]+$/),
  sizeBytes: z.string().regex(/^\d+$/),
  folderId: z.string().nullable().optional(),
  targetAccountId: z.string().nullable().optional(),
})

export type ResumableInitInput = z.infer<typeof resumableInitSchema>

export function parseBatchMeta(value: string): UploadMeta[] {
  return batchMetaSchema.parse(JSON.parse(value))
}

export function parseResumableInit(value: unknown): ResumableInitInput {
  return resumableInitSchema.parse(value)
}

export function nonEmptyOr(value: string | null | undefined, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

export function nonEmptyOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

export function resolveUploadMeta(options: {
  fields: FormFields
  batchMeta: UploadMeta[] | null
  fieldName: string
  info: UploadFileInfo
}): UploadMeta | null | undefined {
  const { fields, batchMeta, fieldName, info } = options
  if (batchMeta !== null) return batchMeta.find((item) => item.fieldName === fieldName)
  if (fields.sizeBytes === undefined || fields.sizeBytes === ZERO_BYTES) return null
  return {
    fieldName,
    sizeBytes: fields.sizeBytes,
    fileName: nonEmptyOr(fields.fileName, info.filename),
    mimeType: nonEmptyOr(fields.mimeType, nonEmptyOr(info.mimeType, DEFAULT_MIME_TYPE)),
    folderId: fields.folderId,
  }
}

export function validateFormMeta(
  meta: UploadMeta | null | undefined,
  maxUploadBytes: bigint,
): UploadMetaResult {
  if (meta === null || meta === undefined || meta.sizeBytes <= ZERO_BYTES) {
    return {
      failure: {
        code: 'UPLOAD_SIZE_REQUIRED',
        message: 'sizeBytes field must be sent before file field.',
      },
    }
  }
  if (meta.sizeBytes > maxUploadBytes) {
    return { failure: { code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' } }
  }
  return { meta }
}

export function resumableSizeFailure(
  sizeBytes: bigint,
  maxUploadBytes: bigint,
): UploadRequestFailure | null {
  if (sizeBytes <= ZERO_BYTES)
    return { code: 'UPLOAD_SIZE_REQUIRED', message: 'Valid sizeBytes required.' }
  if (sizeBytes > maxUploadBytes)
    return { code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' }
  return null
}

export function parseContentRange(
  header: unknown,
  expectedSize: bigint,
): ContentRange | UploadRequestFailure {
  if (typeof header !== 'string' || header === '') {
    return { code: 'MISSING_CONTENT_RANGE', message: 'Content-Range header is required.' }
  }
  const match = CONTENT_RANGE_PATTERN.exec(header)
  if (match === null)
    return { code: 'INVALID_CONTENT_RANGE', message: 'Invalid Content-Range format.' }
  const startByte = BigInt(match[1])
  const endByte = BigInt(match[2])
  const totalBytes = BigInt(match[3])
  if (totalBytes !== expectedSize || startByte > endByte || endByte >= totalBytes) {
    return { code: 'INVALID_CONTENT_RANGE', message: 'Range does not match the upload session.' }
  }
  return { header, startByte, endByte, totalBytes }
}

export function isContentRangeFailure(
  value: ContentRange | UploadRequestFailure,
): value is UploadRequestFailure {
  return 'code' in value
}

export function validateS3CompleteRange(range: ContentRange): UploadRequestFailure | null {
  if (range.startByte === ZERO_BYTES && range.endByte + ONE_BYTE === range.totalBytes) return null
  return { code: 'INVALID_CONTENT_RANGE', message: 'S3 requires a complete file in one request.' }
}

export function parseAcknowledgedOffset(rangeHeader: string | null | undefined): string {
  if (typeof rangeHeader !== 'string') return '0'
  const match = ACKNOWLEDGED_RANGE_PATTERN.exec(rangeHeader)
  return match === null ? '0' : String(BigInt(match[1]) + ONE_BYTE)
}

export function isFailedProviderUploadStatus(status: number): boolean {
  return FAILED_PROVIDER_UPLOAD_STATUSES.includes(status)
}

export function uploadFailureDetails(error: unknown): UploadRequestFailure {
  if (error instanceof HttpError) return { code: error.code, message: error.message }
  return { code: 'UPLOAD_FAILED', message: 'Upload failed' }
}
