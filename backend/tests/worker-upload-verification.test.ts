import { afterEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { acknowledgeUpload, canAcknowledgePut } from '../src/modules/workers/verify-upload.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

const etag = '"generation-1"'
const url = 'https://storage.test/key?X-Amz-Signature=fixture&X-Amz-SignedHeaders=host%3Bif-match'
const digest = createHash('sha256').update('file').digest('hex')
const options = { bytes: 4, digest, signal: new AbortController().signal }
const headers = { etag, 'content-length': '4' }

function challenge(ticket = { etag, url }, bytes?: number) {
  const body = JSON.stringify(ticket)
  return new Response(body, { status: 202, headers: { 'content-length': String(bytes ?? Buffer.byteLength(body)) } })
}

test('only a failed conditional create can proceed to reconciliation', () => {
  const conflict = new Response(null, { status: 412 })
  assert.equal(canAcknowledgePut(conflict, new Headers()), false)
  assert.equal(canAcknowledgePut(conflict, new Headers({ 'if-match': etag })), false)
  const headers = new Headers({ 'if-none-match': '*' })
  assert.equal(canAcknowledgePut(conflict, headers), true)
  assert.equal(canAcknowledgePut(new Response(null, { status: 403 }), headers), false)
})

test('readback only uses the signed storage ticket and acknowledges the verified generation', async () => {
  const acknowledgements: (string | undefined)[] = []
  globalThis.fetch = (async (request, init) => {
    assert.equal(String(request), url)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    assert.ok(init && 'decompress' in init && init.decompress === false)
    assert.deepEqual(init?.headers, { 'if-match': etag, 'accept-encoding': 'identity' })
    return new Response('file', { headers })
  }) as typeof fetch
  const response = await acknowledgeUpload(options, async verified => {
    acknowledgements.push(verified)
    return verified ? new Response(null, { status: 204 }) : challenge()
  })
  assert.equal(response.status, 204)
  assert.deepEqual(acknowledgements, [undefined, etag])
})

test('native success and rejected leases never trigger a storage request', async () => {
  globalThis.fetch = Object.assign(async () => { throw new Error('Unexpected fetch') }, { preconnect: originalFetch.preconnect })
  for (const status of [204, 403, 409]) {
    const result = await acknowledgeUpload(options, async () => new Response(null, { status }))
    assert.equal(result.status, status)
  }
})

test('unsigned, weak, insecure or oversized tickets fail before fetching any object', async () => {
  globalThis.fetch = Object.assign(async () => { throw new Error('Unexpected fetch') }, { preconnect: originalFetch.preconnect })
  for (const response of [
    challenge({ etag: 'W/' + etag, url }),
    challenge({ etag, url: url.replace('https:', 'http:') }),
    challenge({ etag, url: url.replace('if-match', 'range') }),
    challenge({ etag, url: url.replace('Signature=fixture', 'Signature=') }),
    challenge({ etag, url: url + '#fragment' }),
    challenge(undefined, 16_385),
  ]) await assert.rejects(acknowledgeUpload(options, async () => response), /Invalid verification/)
})

test('readback rejects storage errors, changed generations, compression, truncation and wrong hashes', async () => {
  for (const response of [
    new Response('file', { headers, status: 412 }),
    new Response('file', { headers: { ...headers, etag: '"changed"' } }),
    new Response('file', { headers: { ...headers, 'content-encoding': 'gzip' } }),
    new Response('file', { headers: { ...headers, 'content-length': '5' } }),
    new Response('fil', { headers }),
    new Response('file!', { headers }),
    new Response('fake', { headers }),
  ]) {
    let posts = 0
    globalThis.fetch = Object.assign(async () => response, { preconnect: originalFetch.preconnect })
    await assert.rejects(acknowledgeUpload(options, async () => {
      posts++
      return challenge()
    }), /Stored output did not match/)
    assert.equal(posts, 1)
  }
})

test('a lost worker lease cancels readback and prevents the final acknowledgement', async () => {
  const controller = new AbortController()
  let posts = 0
  globalThis.fetch = Object.assign(async () => {
    controller.abort(new Error('Lease lost'))
    return new Response('file', { headers })
  }, { preconnect: originalFetch.preconnect })
  await assert.rejects(acknowledgeUpload({ ...options, signal: controller.signal }, async () => {
    posts++
    return challenge()
  }), /Lease lost/)
  assert.equal(posts, 1)
})
