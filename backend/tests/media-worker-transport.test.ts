import { afterEach, mock, test } from 'bun:test'
import { spyOnFetch } from './fetch-spy.js'
import assert from 'node:assert/strict'
import { MediaWorkerClient } from '../src/modules/media-renderer/client.js'
import type { MediaClaim } from '../src/modules/media-renderer/types.js'
import { processMediaJob } from '../src/scripts/media-worker.js'

const credential = 'worker-test-token'
const signal = new AbortController().signal
const job: MediaClaim = {
  id: 'job-1', task: 'image.thumbnail', lease: 'test-lease', mimeType: 'image/png',
  sizeBytes: '4', profileVersion: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
}

test('worker transport limits cleartext to loopback and the private Compose default', () => {
  for (const base of [
    'https://media.example/api/worker/v2/media', 'http://localhost:4000/', 'http://127.1:4000/',
    'http://[::1]:4000/', 'http://backend:4000/worker/v2/media',
  ]) assert.doesNotThrow(() => new MediaWorkerClient(base, credential), base)

  for (const base of [
    'http://media.example/', 'http://127.evil.example/', 'http://backend:5000/worker/v2/media',
    'http://backend:4000/unrelated', 'https://media.example/?', 'https://media.example/#',
    'https://user:private@media.example/', 'invalid url with private details',
  ]) assert.throws(() => new MediaWorkerClient(base, credential), { message: 'Invalid media worker configuration' })
  assert.throws(() => new MediaWorkerClient('https://media.example/', 'x'.repeat(513)), { message: 'Invalid media worker configuration' })
})

test('overlong streamed ranges are cancelled without requesting the rest', async () => {
  let cancelled = false
  const fetch = spyOnFetch(async (url, init = {}) => {
    assert.equal(url, 'https://media.example/jobs/job-1/input')
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), `Bearer ${credential}`)
    assert.equal(headers.get('x-worker-lease'), job.lease)
    assert.equal(headers.get('range'), 'bytes=0-3')
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(5)) },
      cancel() { cancelled = true },
    })
    return new Response(stream, { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } })
  })
  const client = new MediaWorkerClient('https://media.example/', credential)
  await assert.rejects(client.readRange(job, { start: 0, end: 3, total: 4, signal }), { code: 'INPUT_UNAVAILABLE' })
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(cancelled, true)
})

test('thumbnail worker rejects a legacy byte response instead of consuming it', async () => {
  let cancelled = false
  const fetch = spyOnFetch(async () => new Response(new ReadableStream<Uint8Array>({
    cancel() { cancelled = true },
  }), { status: 200 }))
  const client = new MediaWorkerClient('https://media.example/', credential)
  await assert.rejects(client.readRange(job, { start: 0, end: 3, total: 4, signal }), { code: 'INPUT_UNAVAILABLE' })
  assert.equal(cancelled, true)
  assert.equal(fetch.mock.calls.length, 1)
})

test('renewal that finishes after shutdown cannot publish or report failure', async () => {
  const shutdown = new AbortController()
  const writes: string[] = []
  const client = {
    heartbeat: async () => {}, claim: async () => null, readRange: async () => Buffer.alloc(0),
    renew: async () => { shutdown.abort(); return job.expiresAt },
    result: async () => { writes.push('result') },
    fail: async () => { writes.push('fail') },
  }
  await processMediaJob(client, { job, shutdown: shutdown.signal, timing: {
    renewMaxMs: 1,
    render: async (_job, { signal: workSignal }) => {
      await new Promise<void>(resolve => workSignal.addEventListener('abort', () => resolve(), { once: true }))
      return Buffer.from('mock thumbnail')
    },
  } })
  assert.deepEqual(writes, [])
})

afterEach(() => { mock.restore() })

test('S3 thumbnail ranges never forward lease headers or fall back after a rejected signed GET', async () => {
  const { spyOnFetch } = await import('./fetch-spy.js')
  const calls: string[] = []
  const client = new MediaWorkerClient('https://media.example/', credential)
  let reject = false
  const mock = spyOnFetch(async (url, init) => {
    const headers = new Headers(init?.headers)
    const host = new URL(String(url)).hostname
    calls.push(host)
    assert.equal(headers.get('range'), 'bytes=2-5')
    if (host === 'media.example') {
      assert.equal(headers.get('x-worker-lease'), job.lease)
      if (headers.has('x-9drive-input')) return Response.json({ url: 'https://storage.invalid/object?X-Amz-Signature=test', etag: '"revision"' },
        { headers: { 'X-9Drive-Input': 's3' } })
    } else {
      assert.equal(headers.has('authorization'), false)
      assert.equal(headers.has('x-worker-lease'), false)
      assert.equal(headers.get('if-match'), '"revision"')
      assert.equal(init?.redirect, 'error')
      if (reject) return new Response(null, { status: 403 })
    }
    return new Response('data', { status: 206, headers: { etag: '"revision"', 'Content-Length': '4', 'Content-Range': 'bytes 2-5/10' } })
  })
  try {
    const bytes = await client.readRange(job, { start: 2, end: 5, total: 10, signal: new AbortController().signal })
    assert.equal(bytes.toString(), 'data')
    reject = true
    await assert.rejects(client.readRange(job, { start: 2, end: 5, total: 10, signal: new AbortController().signal }),
      { code: 'INPUT_UNAVAILABLE' })
    assert.deepEqual(calls, ['media.example', 'storage.invalid', 'media.example', 'storage.invalid'])
  } finally { mock.mockRestore() }
})
