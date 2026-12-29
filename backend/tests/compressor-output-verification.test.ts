import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { verifyDirect } from '../src/modules/compressor/client-direct.js'

test('verification reads the pinned object and rejects changed or incomplete bytes', async () => {
  const digest = createHash('sha256').update('data').digest('hex')
  const ticket = { url: 'https://storage.example/object?X-Amz-Signature=test&X-Amz-SignedHeaders=host%3Bif-match',
    etag: '"pinned"', sizeBytes: '4', sha256: digest }
  const original = globalThis.fetch
  let body = 'data'
  let etag = '"pinned"'
  globalThis.fetch = (async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('if-match'), ticket.etag)
    assert.equal(init?.redirect, 'error')
    return new Response(body, { headers: { etag } })
  }) as typeof fetch
  try {
    const verify = () => verifyDirect({ ticket: async () => ticket, digest, signal: new AbortController().signal, timeoutMs: 1000 })
    assert.equal(await verify(), true)
    body = 'evil'
    assert.equal(await verify(), false)
    body = 'dat'
    assert.equal(await verify(), false)
    body = 'data'
    etag = '"other"'
    assert.equal(await verify(), false)
  } finally {
    globalThis.fetch = original
  }
})
