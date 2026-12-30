import { matchesSource, sourceHeaders, verifiedSourceTicket, checkSourceDigest } from '../workers/source-ticket.js'
import { workerCapacityCode } from '../workers/capacity.js'
import { discard, parseOutputOffset, type PutOutputOptions } from './client-protocol.js'
import { receiveInput, verifyOutputBody } from './client-transfer.js'

// WHY: A dated verification ticket binds Last-Modified + size + SHA-256;
// WHY: the body digest is rechecked by verifyOutputBody, so a "" ETag alone
// WHY: never passes. The if-unmodified-since header must be signed.

export type TicketRequest = { action: 'input' | 'verify' } | { action: 'part' | 'ack'; offset: string }
type Ticket = (request: TicketRequest) => Promise<unknown>
type DirectOptions = { ticket: Ticket; timeoutMs: number; signal: AbortSignal }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

// WHY: Date.prototype.toUTCString() always renders IMF-fixdate, e.g.
// WHY: "Sun, 01 Feb 2026 00:00:00 GMT" — exactly 29 chars. Requiring the
// WHY: canonical form rejects non-padded or alternate date spellings.
const HTTP_DATE_LENGTH = 29

function signedUrl(value: unknown) {
  if (!record(value) || typeof value.url !== 'string') return null
  const url = URL.parse(value.url)
  return url?.protocol === 'https:' && !url.username && !url.password &&
    url.searchParams.has('X-Amz-Signature') ? url : null
}

// WHY: Storage requests must never inherit API authentication, lease headers or redirects.
async function storage(options: DirectOptions, { url, ...init }: RequestInit & { url: URL }) {
  return await fetch(url, { ...init, decompress: false, credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) })
}

export async function downloadDirect(options: DirectOptions & { expected: bigint; destination: string; onBytes?: (bytes: number) => void }) {
  const ticket = await options.ticket({ action: 'input' })
  const url = signedUrl(ticket)
  const parsed = verifiedSourceTicket.safeParse(ticket)
  if (!url || !parsed.success) return false
  const condition = parsed.data
  try {
    const response = await storage(options, { url, headers: { ...sourceHeaders(condition), 'Accept-Encoding': 'identity' } })
    if (!matchesSource(response, condition)) {
      await discard(response)
      return false
    }
    await receiveInput(condition.sha256 !== undefined ? checkSourceDigest(response, condition.sha256) : response, options)
    return true
  } catch (error) {
    if (workerCapacityCode(error)) throw error
    options.signal.throwIfAborted()
    return false
  }
}

type StrongTicket = { etag: string; sizeBytes: string; sha256: string }
type DatedTicket = { lastModified: string; sizeBytes: string; sha256: string }

function verificationTicket(value: unknown, digest: string): value is StrongTicket | DatedTicket {
  if (!record(value) || typeof value.sizeBytes !== 'string' || !/^[1-9]\d{0,17}$/.test(value.sizeBytes) ||
    !/^[a-f0-9]{64}$/.test(digest) || value.sha256 !== digest) return false
  if (typeof value.etag === 'string' && value.etag !== '') return !('lastModified' in value)
  return typeof value.lastModified === 'string' && value.lastModified.length === HTTP_DATE_LENGTH &&
    new Date(value.lastModified).toUTCString() === value.lastModified
}

type VerificationTicket = StrongTicket | DatedTicket

function isDatedTicket(ticket: VerificationTicket): ticket is DatedTicket {
  return !('etag' in ticket)
}

function signedHeaderName(dated: boolean) {
  return dated ? 'if-unmodified-since' : 'if-match'
}

function hasSignedHeader(options: { headers: string[] | undefined; dated: boolean }) {
  return options.headers?.includes(signedHeaderName(options.dated))
}

function verificationHeaders(options: { ticket: VerificationTicket; dated: boolean }): Record<string, string> {
  const { ticket, dated } = options
  if (dated && 'lastModified' in ticket) {
    const { lastModified } = ticket
    return { 'If-Unmodified-Since': lastModified, 'Accept-Encoding': 'identity' }
  }
  if ('etag' in ticket) {
    const { etag } = ticket
    return { 'If-Match': etag, 'Accept-Encoding': 'identity' }
  }
  return { 'Accept-Encoding': 'identity' }
}

function matchesResponseTicket(options: { response: Response; ticket: VerificationTicket; dated: boolean }) {
  const { response, ticket, dated } = options
  if (dated && 'lastModified' in ticket) {
    const { lastModified } = ticket
    if (response.headers.get('last-modified') !== lastModified) return false
  } else if ('etag' in ticket) {
    const { etag } = ticket
    if (response.headers.get('etag') !== etag) return false
  }
  return true
}

async function readVerifiedBody(options: { response: Response; ticket: VerificationTicket; dated: boolean; digest: string }) {
  const { response, ticket, digest } = options
  if (!matchesResponseTicket(options)) {
    // WHY: The GET itself is conditional; still require the exact
    // WHY: Last-Modified generation before trusting the body digest.
    await discard(response)
    return false
  }
  return await verifyOutputBody(response, { expected: BigInt(ticket.sizeBytes), digest })
}

export async function verifyDirect(options: DirectOptions & { digest: string }) {
  const ticket = await options.ticket({ action: 'verify' })
  const url = signedUrl(ticket)
  if (!url || !verificationTicket(ticket, options.digest)) return false
  const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
  const dated = isDatedTicket(ticket)
  if (!hasSignedHeader({ headers: signed, dated })) return false
  try {
    const response = await storage(options, { url, headers: verificationHeaders({ ticket, dated }) })
    return await readVerifiedBody({ response, ticket, dated, digest: options.digest })
  } catch (error) {
    if (workerCapacityCode(error)) throw error
    options.signal.throwIfAborted()
    return false
  }
}

export async function uploadDirect(options: DirectOptions & Pick<PutOutputOptions, 'start' | 'total' | 'chunk'>) {
  const offset = String(options.start)
  const url = signedUrl(await options.ticket({ action: 'part', offset }))
  if (!url) return null
  try {
    const response = await storage(options, { url, method: 'PUT', body: new Uint8Array(options.chunk) })
    await discard(response)
    if (!response.ok) return null
  } catch (error) {
    if (workerCapacityCode(error)) throw error
    options.signal.throwIfAborted()
    return null
  }
  // WHY: An ambiguous acknowledgement must reconcile via openOutput before retrying a part.
  const ack = await options.ticket({ action: 'ack', offset })
  if (record(ack) && ack.direct === false) return null
  return parseOutputOffset(ack, options.total)
}
