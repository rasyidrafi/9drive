import { z } from 'zod'
import { createHash } from 'node:crypto'

const maxEtagLength = 1024
const maxUrlLength = 8192
const dateLength = 29
const date = z.string().length(dateLength).refine(value => new Date(value).toUTCString() === value)
export const sourceFields = {
  etag: z.string().max(maxEtagLength).regex(/^"[^"\x00-\x1f\x7f]+"$/).optional(),
  lastModified: date.optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}
type Condition = { etag?: string; lastModified?: string; sha256?: string }

export function oneCondition(value: Condition): boolean {
  /* WHY: A strong ticket may carry the content digest alongside its ETag so
   * the consumer can verify bytes, not just the conditional validator. */
  return value.lastModified === undefined || (value.sha256 !== undefined && value.etag === undefined)
}

export const sourceTicket = z.strictObject({ url: z.string().max(maxUrlLength), ...sourceFields }).refine(oneCondition)

export const verifiedSourceTicket = sourceTicket.refine(ticket => ticket.lastModified === undefined || ticket.sha256 !== undefined)

export function sourceHeaders(ticket: Condition & { url: string }): Record<string, string> {
  if (ticket.lastModified !== undefined) {
    const url = new URL(ticket.url)
    const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
    if (!signed?.includes('if-unmodified-since') || (url.searchParams.get('X-Amz-Signature') ?? '') === '') throw new Error('Unsigned source generation')
    return { 'if-unmodified-since': ticket.lastModified }
  }
  if (ticket.etag !== undefined) return { 'if-match': ticket.etag }
  return {}
}

export function matchesSource(response: Response, ticket: Condition) {
  if (ticket.lastModified !== undefined) return response.headers.get('last-modified') === ticket.lastModified
  return ticket.etag === undefined || response.headers.get('etag') === ticket.etag
}

// WHY: Never finish a whole-file transfer for a dated source until the worker
// WHY: has checked the same bytes that its decoder will see.
export function checkSourceDigest(response: Response, expected: string): Response {
  if (!response.ok || !response.body) return response
  const hash = createHash('sha256')
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk) },
    flush() { if (hash.digest('hex') !== expected) throw new Error('Storage source mismatch') },
  }))
  return new Response(stream, { status: response.status, headers: response.headers })
}
