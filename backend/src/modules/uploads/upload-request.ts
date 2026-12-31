import { z } from 'zod'

export const DEFAULT_CANCEL_RETRY_AFTER_SECONDS = 30
export const ZERO_BYTES = 0n

const MAX_FILE_NAME_LENGTH = 255
const MAX_MIME_TYPE_LENGTH = 191
export type UploadRequestFailure = { code: string; message: string }

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)
export const uploadRequestIdSchema = z.uuid().regex(/^[a-f0-9-]+$/)
const resumableInitSchema = z.strictObject({
  requestId: uploadRequestIdSchema.optional(),
  fileName: z.string().min(1).max(MAX_FILE_NAME_LENGTH),
  mimeType: z
    .string()
    .min(1)
    .max(MAX_MIME_TYPE_LENGTH)
    .regex(/^[^\r\n]+$/),
  sizeBytes: z.string().regex(/^\d+$/),
  folderId: z.string().nullable().optional(),
  targetAccountId: z.string().nullable().optional(),
  sha256: sha256Schema,
  allowDuplicate: z.boolean().default(false),
})

export type ResumableInitInput = z.infer<typeof resumableInitSchema>

export function parseResumableInit(value: unknown): ResumableInitInput {
  return resumableInitSchema.parse(value)
}

export function nonEmptyOrNull(value: string | null | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null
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
