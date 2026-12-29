import { createHash } from 'node:crypto'
import { HTTP } from '../../utils/http-status.js'

// WHY: A lost PUT response can leave an identical object behind. Only the subsequent proof can accept it.
export function canAcknowledgePut(response: Response, headers: Headers) {
  return response.ok || (response.status === HTTP.PRECONDITION_FAILED && headers.get('if-none-match') === '*')
}

const maxTicketBytes = 16_384
const maxEtagLength = 1024

function parseTicket(value: unknown) {
  if (value === null || typeof value !== 'object' || !('url' in value) || !('etag' in value) ||
    typeof value.url !== 'string' || typeof value.etag !== 'string' ||
    value.etag.length > maxEtagLength || !/^"[^"\x00-\x1f\x7f]+"$/.test(value.etag)) return undefined
  const url = storageUrl(value.url)
  return url ? { url, etag: value.etag } : undefined
}

function storageUrl(value: string) {
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') return undefined
  const headers = url.searchParams.get('X-Amz-SignedHeaders') ?? ''
  const signature = url.searchParams.get('X-Amz-Signature') ?? ''
  if (signature === '' || !headers.split(';').includes('if-match')) return undefined
  return url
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

// WHY: Some S3 services omit SHA-256 on HEAD. Only the worker can verify the stored bytes.
export async function acknowledgeUpload(options: Verification, post: (verifiedEtag?: string) => Promise<Response>) {
  const challenge = await post()
  if (challenge.status !== HTTP.ACCEPTED) return challenge
  const length = Number(challenge.headers.get('content-length'))
  if (!Number.isSafeInteger(length) || length < 1 || length > maxTicketBytes) {
    await challenge.body?.cancel()
    throw new Error('Invalid verification response')
  }
  const ticket = parseTicket(await challenge.json())
  if (!ticket) throw new Error('Invalid verification ticket')
  const response = await fetch(ticket.url, { credentials: 'omit', signal: options.signal, redirect: 'error',
    decompress: false, headers: { 'if-match': ticket.etag, 'accept-encoding': 'identity' } })
  try {
    if (response.headers.get('etag') !== ticket.etag || !await matches(response, options)) {
      throw new Error('Stored output did not match the verified output')
    }
  } finally { await response.body?.cancel().catch(() => undefined) }
  return await post(ticket.etag)
}
