import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NativeWorkerClient, NativeWorkerError, MEDIA_TASKS, COMPRESSION_TASKS, AI_TASKS, PROCESSING_TASKS } from '../src/index.ts'

test('native catalog covers the sixteen v2 tasks', () => {
  assert.equal(new Set([...MEDIA_TASKS, ...COMPRESSION_TASKS, ...AI_TASKS, ...PROCESSING_TASKS]).size, 16)
})

test('native namespaces use their own heartbeat and lease endpoints', async () => {
  const original = globalThis.fetch
  const calls: { url: string; init: RequestInit }[] = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response(JSON.stringify(calls.length === 2 ? { job: { id: 'job-1', task: 'image.compress', leaseToken: 'lease' } } : {}), { status: 200 })
  }
  try {
    const client = new NativeWorkerClient('https://example.test/api', 'compression', 'token')
    const signal = new AbortController().signal
    await client.heartbeat({ tasks: ['image.compress'], concurrency: 1 }, signal)
    const job = await client.claim(signal)
    assert.ok(job)
    await client.openOutput(job, { sizeBytes: '3', mimeType: 'image/webp', sha256: 'a'.repeat(64) }, signal)
    assert.equal(calls[0]?.url, 'https://example.test/api/worker/v2/compression/heartbeat')
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { protocolVersion: 2, capabilities: { tasks: ['image.compress'], concurrency: 1 } })
    assert.equal((calls[2]?.init.headers as Record<string, string>)['X-Worker-Lease'], 'lease')
    assert.equal(calls[2]?.init.redirect, 'error')
  } finally { globalThis.fetch = original }
})

test('AI session rotation and stale lease errors', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer session')
    return new Response('{}', { status: 409 })
  }
  try {
    const client = new NativeWorkerClient('https://example.test/worker/v2/ai', 'ai', 'credential')
    client.setToken('session')
    await assert.rejects(client.renew({ id: 'a', leaseToken: 'lease' }, new AbortController().signal), (error: unknown) => error instanceof NativeWorkerError && error.code === 'LEASE_LOST')
    assert.throws(() => new NativeWorkerClient('https://example.test/worker/v2/media', 'ai', 'token'))
  } finally { globalThis.fetch = original }
})

test('media accepts empty HTTP 204 responses and a v2 base', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://example.test/api/worker/v2/media/heartbeat')
    return new Response(null, { status: 204 })
  })
  const client = new NativeWorkerClient('https://example.test/api/worker/v2', 'media', 'token')
  assert.deepEqual(await client.heartbeat({ concurrency: 1, formats: ['image/jpeg'] }, new AbortController().signal), {})
})
