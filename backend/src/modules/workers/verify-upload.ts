import { createHash } from 'node:crypto'
import { HTTP } from '../../utils/http-status.js'

// WHY: A lost PUT response can leave an identical object behind. Only the subsequent proof can accept it.
export function canAcknowledgePut(response: Response, headers: Headers) {
  return response.ok || (response.status === HTTP.PRECONDITION_FAILED && headers.get('if-none-match') === '*')
}

const maxTicketBytes = 16_384
const maxEtagLength = 1024
const httpDateLength = 29

type Ticket = { kind: 'strong'; url: URL; etag: string } | { kind: 'dated'; url: URL; lastModified: string }

function storageUrl(value: unknown, header: string): URL | undefined {
  if (typeof value !== 'string') return undefined
  const url = URL.parse(value)
  if (url === null) return undefined
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') return undefined
  const headers = url.searchParams.get('X-Amz-SignedHeaders') ?? ''
  if (url.searchParams.get('X-Amz-Signature') === '' || !headers.split(';').includes(header)) return undefined
  return url
}

function parseDatedTicket(record: Record<string, unknown>, digest: string): Ticket | undefined {
  if (typeof record.lastModified !== 'string') return undefined
  if ('etag' in record || record.lastModified.length !== httpDateLength ||
      new Date(record.lastModified).toUTCString() !== record.lastModified ||
      record.sha256 !== digest) return undefined
  const url = storageUrl(record.url, 'if-unmodified-since')
  return url ? { kind: 'dated', url, lastModified: record.lastModified } : undefined
}

function parseStrongTicket(record: Record<string, unknown>): Ticket | undefined {
  if (typeof record.etag !== 'string' || record.etag.length > maxEtagLength ||
      !/^"[^"\x00-\x1f\x7f]+"$/.test(record.etag)) return undefined
  const url = storageUrl(record.url, 'if-match')
  return url ? { kind: 'strong', url, etag: record.etag } : undefined
}

function parseTicket(value: unknown, digest: string): Ticket | undefined {
  if (typeof value !== 'object' || value === null || !('url' in value)) return undefined
  const record = value as Record<string, unknown>
  return parseDatedTicket(record, digest) ?? parseStrongTicket(record)
}

type Verification = { bytes: number; digest: string; signal: AbortSignal }

async function matches(response: Response, { bytes, digest, signal }: Verification) {
  if (response.status !== HTTP.OK || response.body === null ||
      response.headers.get('content-length') !== String(bytes) ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))) return false
  const reader = response.body.getReader()
  const hash = createHash('sha256')
  let received = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const result = await reader.read()
      if (result.done) break
      const value: unknown = result.value
      if (!(value instanceof Uint8Array)) return false
      received += value.byteLength
      if (received > bytes) return false
      hash.update(value)
    }
    return received === bytes && hash.digest('hex') === digest
  } finally { reader.releaseLock() }
}

async function verifyReadback(ticket: Ticket, options: Verification) {
  const headers: Record<string, string> = ticket.kind === 'dated'
    ? { 'if-unmodified-since': ticket.lastModified, 'accept-encoding': 'identity' }
    : { 'if-match': ticket.etag, 'accept-encoding': 'identity' }
  const response = await fetch(ticket.url, { credentials: 'omit', signal: options.signal, redirect: 'error',
    decompress: false, headers })
  try {
    const generationMatches = ticket.kind === 'dated'
      ? response.headers.get('last-modified') === ticket.lastModified
      : response.headers.get('etag') === ticket.etag
    if (!generationMatches || !await matches(response, options)) {
      throw new Error('Stored output did not match the verified output')
    }
  } finally { await response.body?.cancel().catch(() => undefined) }
}

// WHY: Some S3 services omit SHA-256 on HEAD. Only the worker can verify the stored bytes.
export async function acknowledgeUpload(
  options: Verification,
  post: (verifiedEtag?: string, verifiedLastModified?: string) => Promise<Response>,
) {
  const challenge = await post()
  if (challenge.status !== HTTP.ACCEPTED) return challenge
  const length = Number(challenge.headers.get('content-length'))
  if (!Number.isSafeInteger(length) || length < 1 || length > maxTicketBytes) {
    await challenge.body?.cancel()
    throw new Error('Invalid verification response')
  }
  const ticket = parseTicket(await challenge.json(), options.digest)
  if (!ticket) throw new Error('Invalid verification ticket')
  await verifyReadback(ticket, options)
  return await (ticket.kind === 'dated' ? post(undefined, ticket.lastModified) : post(ticket.etag))
}
