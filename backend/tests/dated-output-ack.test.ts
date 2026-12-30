import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { acknowledgeUpload } from '../src/modules/workers/verify-upload.js'

const bytes = Buffer.from('stored output bytes')
const digest = createHash('sha256').update(bytes).digest('hex')
const lastModified = 'Wed, 30 Dec 2026 11:23:04 GMT'
const originalFetch = globalThis.fetch
afterAll(() => { globalThis.fetch = originalFetch })

function ticketResponse(ticket: unknown) {
  const body = JSON.stringify(ticket)
  return new Response(body, { status: 202, headers: { 'content-length': String(Buffer.byteLength(body)) } })
}

function ackHarness(ticket: unknown, stored: { body: Buffer; headers: Record<string, string> }) {
  const calls: Array<{ etag?: string; lastModified?: string }> = []
  let sentHeaders: Headers | undefined
  Reflect.set(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    sentHeaders = new Headers(init?.headers)
    return new Response(new Uint8Array(stored.body), { status: 200, headers: stored.headers })
  })
  const post = async (etag?: string, verifiedLastModified?: string) => {
    calls.push({ etag, lastModified: verifiedLastModified })
    return calls.length === 1 ? ticketResponse(ticket) : new Response(null, { status: 204 })
  }
  return { calls, post, sentHeaders: () => sentHeaders }
}

test('a dated readback ticket acknowledges with the observed Last-Modified', async () => {
  const ticket = {
    url: 'https://storage.invalid/object?X-Amz-Signature=abc&X-Amz-SignedHeaders=if-unmodified-since',
    lastModified, sha256: digest,
  }
  const harness = ackHarness(ticket, {
    body: bytes,
    headers: { 'content-length': String(bytes.length), 'last-modified': lastModified },
  })
  const response = await acknowledgeUpload({ bytes: bytes.length, digest, signal: new AbortController().signal }, harness.post)
  assert.equal(response.status, 204)
  assert.equal(harness.sentHeaders()?.get('if-unmodified-since'), lastModified)
  assert.deepEqual(harness.calls[1], { etag: undefined, lastModified })
})

test('a dated readback with a different Last-Modified or digest never acknowledges', async () => {
  const ticket = {
    url: 'https://storage.invalid/object?X-Amz-Signature=abc&X-Amz-SignedHeaders=if-unmodified-since',
    lastModified, sha256: digest,
  }
  const wrongDate = ackHarness(ticket, {
    body: bytes,
    headers: { 'content-length': String(bytes.length), 'last-modified': 'Wed, 30 Dec 2026 11:23:05 GMT' },
  })
  await assert.rejects(
    acknowledgeUpload({ bytes: bytes.length, digest, signal: new AbortController().signal }, wrongDate.post),
    { message: 'Stored output did not match the verified output' })
  const wrongBytes = Buffer.from('other stored bytes!')
  const wrongDigest = ackHarness(ticket, {
    body: wrongBytes,
    headers: { 'content-length': String(wrongBytes.length), 'last-modified': lastModified },
  })
  await assert.rejects(
    acknowledgeUpload({ bytes: wrongBytes.length, digest, signal: new AbortController().signal }, wrongDigest.post),
    { message: 'Stored output did not match the verified output' })
})

test('a strong readback ticket still acknowledges with its ETag', async () => {
  const ticket = {
    url: 'https://storage.invalid/object?X-Amz-Signature=abc&X-Amz-SignedHeaders=if-match',
    etag: '"known"',
  }
  const harness = ackHarness(ticket, {
    body: bytes,
    headers: { 'content-length': String(bytes.length), etag: '"known"' },
  })
  const response = await acknowledgeUpload({ bytes: bytes.length, digest, signal: new AbortController().signal }, harness.post)
  assert.equal(response.status, 204)
  assert.equal(harness.sentHeaders()?.get('if-match'), '"known"')
  assert.deepEqual(harness.calls[1], { etag: '"known"', lastModified: undefined })
})
