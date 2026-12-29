import { matchesSource, sourceHeaders, verifiedSourceTicket, checkSourceDigest } from '../workers/source-ticket.js'
import { workerCapacityCode } from '../workers/capacity.js'
import { discard, parseOutputOffset, type PutOutputOptions } from './client-protocol.js'
import { receiveInput, verifyOutputBody } from './client-transfer.js'

export type TicketRequest = { action: 'input' | 'verify' } | { action: 'part' | 'ack'; offset: string }
type Ticket = (request: TicketRequest) => Promise<unknown>
type DirectOptions = { ticket: Ticket; timeoutMs: number; signal: AbortSignal }

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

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

function verificationTicket(value: unknown, digest: string): value is { etag: string; sizeBytes: string; sha256: string } {
  return record(value) && typeof value.etag === 'string' && value.etag !== '' &&
    typeof value.sizeBytes === 'string' && /^[1-9]\d{0,17}$/.test(value.sizeBytes) &&
    /^[a-f0-9]{64}$/.test(digest) && value.sha256 === digest
}

export async function verifyDirect(options: DirectOptions & { digest: string }) {
  const ticket = await options.ticket({ action: 'verify' })
  const url = signedUrl(ticket)
  if (!url || !verificationTicket(ticket, options.digest) ||
    !url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match')) return false
  try {
    const response = await storage(options, { url, headers: { 'If-Match': ticket.etag, 'Accept-Encoding': 'identity' } })
    if (response.headers.get('etag') !== ticket.etag) {
      await discard(response)
      return false
    }
    return await verifyOutputBody(response, { expected: BigInt(ticket.sizeBytes), digest: options.digest })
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
