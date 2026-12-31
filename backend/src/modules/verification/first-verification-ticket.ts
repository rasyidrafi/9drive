import { z } from 'zod'

// WHY: First verification legitimately receives a dated pin without a digest: blank-ETag objects
// WHY: pin `modified:<ms>:verify`, so the signed ticket has only `lastModified` and this flow
// WHY: establishes the digest by hashing the whole stream. Shared schemas stay strict; this one
// WHY: is only for the establishment flow, which still rechecks generation and CAS-binds acceptance.
const maxEtagLength = 1024
const maxUrlLength = 8192
const dateLength = 29
const date = z.string().length(dateLength).refine(value => new Date(value).toUTCString() === value)
const digest = z.string().regex(/^[0-9a-f]{64}$/)

export const firstVerificationTicket = z.strictObject({
  url: z.string().max(maxUrlLength),
  etag: z.string().max(maxEtagLength).regex(/^"[^"\x00-\x1f\x7f]+"$/).optional(),
  lastModified: date.optional(),
  sha256: digest.optional(),
}).refine(value => value.etag === undefined || value.lastModified === undefined)

export type FirstVerificationTicket = z.infer<typeof firstVerificationTicket>

export function isFirstVerificationTicket(value: unknown): value is FirstVerificationTicket {
  return firstVerificationTicket.safeParse(value).success
}

// WHY: Outside establishment a dated ticket without a digest indicates a pinning bug, not work.
// WHY: Digest-known states must receive a digest-bound or strong-ETag ticket only.
export function canEmitFirstVerificationTicket(ticket: FirstVerificationTicket, digestKnown: string | null | undefined) {
  if (ticket.lastModified === undefined) return true
  if (ticket.sha256 !== undefined) return true
  return digestKnown == null
}
