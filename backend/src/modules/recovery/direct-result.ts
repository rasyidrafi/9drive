import { verifiedEtagSchema } from '../s3/direct-requirements.js'
import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { verifiedGifCoverage } from './coverage.js'
import { presentationMime } from './direct-profiles.js'

const recoveryOverheadBytes = 12n
const proof = z.strictObject({ verifiedEtag: verifiedEtagSchema, bytes: z.int().positive(), digest: z.string().regex(/^[a-f0-9]{64}$/) })
const completion = z.strictObject({
  format: z.string().regex(/^[a-z0-9]{1,32}$/),
  detectedKind: z.enum(['image', 'probe', 'video', 'unknown', 'not_media']),
  result: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.enum(['NORMAL', 'REPAIRED']), mime: z.string() }),
    z.strictObject({ kind: z.literal('PARTIAL'), mime: z.literal('image/gif'),
      coverage: z.strictObject({ frames: z.int(), totalFrames: z.null(), missingTail: z.literal(true) }) }),
    z.strictObject({ kind: z.literal('UNCHANGED') }),
    z.strictObject({ kind: z.enum(['NOT_MEDIA', 'UNAVAILABLE']), reason: z.string().regex(/^[A-Z0-9_]{1,64}$/) }),
  ]),
  proof: proof.optional(),
})

export function invalidResult(): never {
  throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid recovery result.')
}

function verifiedPresentation(data: z.infer<typeof completion>, sourceBytes: bigint) {
  const { result, format, detectedKind, proof } = data
  const mime = presentationMime(format, detectedKind)
  if (!('mime' in result) || mime === undefined || result.mime !== mime || !proof ||
    BigInt(proof.bytes) > sourceBytes + recoveryOverheadBytes) return invalidResult()
  const coverage = result.kind === 'PARTIAL' ? verifiedGifCoverage(result.coverage) : undefined
  if (result.kind === 'PARTIAL' && coverage === undefined) return invalidResult()
  return { outcome: result.kind, outputMime: mime, outputBytes: BigInt(proof.bytes), outputDigest: proof.digest, coverage, proof }
}

export function parseCompletion(metadata: unknown, sourceBytes: bigint) {
  const parsed = completion.safeParse(metadata)
  if (!parsed.success) return invalidResult()
  const { result, proof, format, detectedKind } = parsed.data
  const identity = { detectedFormat: format, detectedKind, detectedMimeType: presentationMime(format, detectedKind) }
  if ('mime' in result) return { ...verifiedPresentation(parsed.data, sourceBytes), ...identity }
  if (proof !== undefined) return invalidResult()
  if (result.kind === 'UNCHANGED') {
    if (presentationMime(format, detectedKind) === undefined) return invalidResult()
    return { outcome: 'NORMAL' as const, ...identity }
  }
  // WHY: All current workers must advertise the complete profile set before claiming.
  if (result.reason === 'RECOVERY_PROFILE_DISABLED' || result.reason === 'RECOVERY_PARTIAL_GIF_DISABLED') return invalidResult()
  return { outcome: result.kind, reasonCode: result.reason, ...identity }
}
