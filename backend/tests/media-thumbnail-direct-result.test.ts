import { afterEach, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { MediaWorkerClient } from '../src/modules/media-renderer/client.js'
import type { MediaClaim } from '../src/modules/media-renderer/types.js'
import { spyOnFetch } from './fetch-spy.js'

const job: MediaClaim = { id: 'job-1', task: 'image.thumbnail', lease: 'lease', mimeType: 'image/png',
  sizeBytes: '4', profileVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString() }
const signal = new AbortController().signal
afterEach(() => mock.restore())

test('thumbnail result signs, uploads without credentials, then acknowledges', async () => {
  const output = Buffer.from('webp')
  const digest = createHash('sha256').update(output).digest('hex')
  let calls = 0
  spyOnFetch(async (url, init = {}) => {
    calls++
    const headers = new Headers(init.headers)
    if (calls === 2) {
      assert.equal(String(url), 'https://storage.example/object')
      assert.equal(init.method, 'PUT')
      assert.equal(init.redirect, 'error')
      assert.equal(headers.has('authorization'), false)
      assert.equal(headers.has('x-worker-lease'), false)
      assert.deepEqual(Buffer.from(init.body as Uint8Array), output)
      return new Response(null, { status: 200 })
    }
    assert.equal(init.method, 'POST')
    assert.equal(headers.get('x-worker-lease'), job.lease)
    assert.equal(headers.get('x-9drive-dimensions'), '20x10')
    assert.deepEqual(JSON.parse(String(init.body)), { action: calls === 1 ? 'sign' : 'ack', bytes: 4, digest })
    return calls === 1 ? Response.json({ url: 'https://storage.example/object', headers: { 'content-type': 'image/webp' } }) : new Response(null, { status: 204 })
  })
  await new MediaWorkerClient('https://media.example/', 'token').result(job, { output, signal, dimensions: { width: 20, height: 10 } })
  assert.equal(calls, 3)
})

test('thumbnail result rejects insecure signed URLs without uploading or acknowledging', async () => {
  const fetch = spyOnFetch(async () => Response.json({ url: 'http://storage.example/object', headers: {} }))
  await assert.rejects(new MediaWorkerClient('https://media.example/', 'token').result(job, { output: Buffer.from('webp'), signal }), { code: 'RESULT_FAILED' })
  assert.equal(fetch.mock.calls.length, 1)
})
