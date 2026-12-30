import { createHash } from 'node:crypto'
import { discard, readJson } from './http.ts'
import { isRecord } from './protocol.ts'

type Operation = { base: string; signal: AbortSignal }
type Range = { start: number; end: number; total: number }
type Proof = { bytes: number; digest: string }

function invalid(): never { throw new Error('Invalid direct storage response') }

function ticketUrl(ticket: unknown, base: string): URL {
  if (!isRecord(ticket) || typeof ticket.url !== 'string' || ticket.url.length > 8192) invalid()
  const url = URL.parse(ticket.url)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.hash ||
      url.hostname === new URL(base).hostname || !url.searchParams.get('X-Amz-Signature')) invalid()
  return url
}

function signedHeaders(url: URL): string[] {
  return url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
}

function datedSource(ticket: Record<string, unknown>, url: URL, headers: Headers) {
  if (ticket.lastModified === undefined) return
  if (ticket.etag !== undefined || typeof ticket.lastModified !== 'string' || ticket.lastModified.length !== 29 ||
      new Date(ticket.lastModified).toUTCString() !== ticket.lastModified || !signedHeaders(url).includes('if-unmodified-since') ||
      typeof ticket.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ticket.sha256)) invalid()
  headers.set('if-unmodified-since', ticket.lastModified)
  return ticket.sha256
}

function verifyInputStream(body: ReadableStream<Uint8Array>, digest: string) {
  const hash = createHash('sha256')
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(value, controller) { hash.update(value); controller.enqueue(value) },
    flush() { if (hash.digest('hex') !== digest) invalid() },
  }))
}

export async function storageInput(ticket: unknown, options: Operation & {
  bytes: number; range?: Range; requireEtag?: boolean
}): Promise<Response> {
  const { base, range, signal, bytes } = options
  const url = ticketUrl(ticket, base)
  if (!isRecord(ticket) || !Number.isSafeInteger(bytes) || bytes <= 0) invalid()
  const headers = new Headers({ 'accept-encoding': 'identity' })
  const digest = datedSource(ticket, url, headers)
  if (!digest && (options.requireEtag || ticket.etag !== undefined)) {
    if (typeof ticket.etag !== 'string' || !/^"[^"\x00-\x1f\x7f]{1,1022}"$/.test(ticket.etag) ||
      !signedHeaders(url).includes('if-match')) invalid()
    headers.set('if-match', ticket.etag)
  }
  if (range) {
    if (!signedHeaders(url).includes('range')) invalid()
    headers.set('range', `bytes=${range.start}-${range.end}`)
  }
  const response = await fetch(url, { credentials: 'omit', redirect: 'error', decompress: false, headers, signal })
  const length = response.headers.get('content-length')
  const partial = range && response.headers.get('content-range') === `bytes ${range.start}-${range.end}/${range.total}`
  if (!response.body || (range ? !partial || ![200, 206].includes(response.status) : response.status !== 200) ||
    (length !== null && length !== String(bytes)) || ![null, 'identity'].includes(response.headers.get('content-encoding')) ||
    (digest && response.headers.get('last-modified') !== ticket.lastModified) ||
    (ticket.etag !== undefined && response.headers.get('etag') !== ticket.etag)) {
    await discard(response)
    invalid()
  }
  if (digest && (!range || (range.start === 0 && bytes === range.total))) {
    return new Response(verifyInputStream(response.body, digest), { status: range ? 206 : 200, headers: response.headers })
  }
  return range && response.status === 200 ? new Response(response.body, { status: 206, headers: response.headers }) : response
}

export async function verifyStored(ticket: unknown, options: Operation & Proof & { preview?: boolean }) {
  const response = await storageInput(ticket, { ...options, requireEtag: !options.preview })
  if (!response.body || response.headers.get('content-length') !== String(options.bytes) ||
    (options.preview && response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'image/webp')) {
    await discard(response)
    invalid()
  }
  const reader = response.body.getReader()
  const hash = createHash('sha256')
  const data = options.preview ? Buffer.alloc(options.bytes) : undefined
  let total = 0
  try {
    for (;;) {
      options.signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength + total > options.bytes) invalid()
      hash.update(value)
      data?.set(value, total)
      total += value.byteLength
    }
    if (total !== options.bytes || hash.digest('hex') !== options.digest) invalid()
    return data
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}

export async function storagePut(ticket: unknown, options: Operation & {
  body: BodyInit; bytes: number; multipart?: boolean
}) {
  const url = ticketUrl(ticket, options.base)
  if (!isRecord(ticket)) invalid()
  const headers = new Headers()
  const signed = signedHeaders(url)
  if (!options.multipart) {
    if (!isRecord(ticket.headers)) invalid()
    for (const [key, value] of Object.entries(ticket.headers)) {
      const name = key.toLowerCase()
      if (!['content-length', 'content-type', 'if-none-match', 'x-amz-checksum-sha256'].includes(name) ||
        !signed.includes(name) || typeof value !== 'string' || headers.has(name)) invalid()
      headers.set(name, value)
    }
    if (headers.get('if-none-match') !== '*' || headers.get('content-length') !== String(options.bytes)) invalid()
  }
  if (!signed.includes('content-length')) invalid()
  headers.set('content-length', String(options.bytes))
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT', credentials: 'omit', redirect: 'error', duplex: 'half',
    body: options.body, signal: options.signal, headers,
  }
  const result = await fetch(url, init)
  await discard(result)
  // A prior conditional create may have succeeded even if the worker missed its acknowledgement.
  if (!result.ok && (options.multipart || result.status !== 412)) invalid()
}

export async function acknowledge(options: Operation & Proof, post: (verifiedEtag?: string, verifiedLastModified?: string) => Promise<Response>) {
  const response = await post()
  if (response.status !== 202) return response
  const ticket = await readJson(response, 'OUTPUT_FAILED')
  if (!isRecord(ticket)) invalid()
  const lastModified = typeof ticket.lastModified === 'string' ? ticket.lastModified : undefined
  if (lastModified === undefined && typeof ticket.etag !== 'string') invalid()
  await verifyStored(ticket, options)
  options.signal.throwIfAborted()
  return lastModified !== undefined ? post(undefined, lastModified) : post(ticket.etag as string)
}

export function validWebp(data: Buffer): boolean {
  if (data.length < 20 || data.toString('ascii', 0, 4) !== 'RIFF' || data.readUInt32LE(4) !== data.length - 8 ||
    data.toString('ascii', 8, 12) !== 'WEBP') return false
  let images = 0
  let offset = 12
  while (offset + 8 <= data.length) {
    const type = data.toString('ascii', offset, offset + 4)
    const size = data.readUInt32LE(offset + 4)
    offset += 8
    if (offset + size > data.length || ['EXIF', 'ICCP', 'XMP ', 'ANIM', 'ANMF'].includes(type)) return false
    if (type === 'VP8X' && (size !== 10 || (data[offset] & 2))) return false
    if (type === 'VP8 ') {
      if (size < 10 || data.readUIntBE(offset + 3, 3) !== 0x9d012a ||
        !(data.readUInt16LE(offset + 6) & 0x3fff) || !(data.readUInt16LE(offset + 8) & 0x3fff)) return false
      images++
    }
    if (type === 'VP8L') {
      if (size < 5 || data[offset] !== 0x2f) return false
      images++
    }
    offset += size + (size & 1)
  }
  return images === 1 && offset === data.length
}
