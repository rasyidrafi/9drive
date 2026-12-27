import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { AiGrant } from '../src/index.ts'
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

test('AI requires the new schema and local profile digest without changing its grants', async t => {
  const rows = JSON.parse(readFileSync(new URL('../../../contracts/ai/profile-digests.fixture.json', import.meta.url), 'utf8')) as (AiGrant & { profileDigest: string })[]
  const preset = rows.find(row => row.task === 'face.analysis')!
  const { task, modelId, modelRevision, profileDigest } = preset
  const grant = { task, modelId, modelRevision }
  const requests: Record<string, unknown>[] = []
  const base = { id: 'job-ai', leaseToken: 'fixture', ...grant }
  let claim: Record<string, unknown> = { ...base, schemaVersion: 2, profileDigest }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return new Response(JSON.stringify(url.endsWith('/claim') ? { job: claim } : {}), { status: 200 })
  })
  const client = new NativeWorkerClient('https://example.test/worker/v2/ai', 'ai', 'fixture', {
    profileDigestFor: key => rows.find(row => row.task === key.task && row.modelId === key.modelId && row.modelRevision === key.modelRevision)?.profileDigest,
  })
  const signal = new AbortController().signal
  const grants = [grant]
  await client.register('enrollment', grants, signal)
  await client.heartbeat({}, signal)
  assert.deepEqual(requests[0], { protocolVersion: 2, aiSchemaVersion: 3, grants, enrollmentToken: 'enrollment' })
  assert.deepEqual(requests[1], { protocolVersion: 2, aiSchemaVersion: 3, capabilities: {} })
  await assert.rejects(client.claim(signal), { code: 'REQUEST_FAILED' })
  for (const bad of [
    { ...base, schemaVersion: 3 },
    { ...base, schemaVersion: 3, profileDigest: '0'.repeat(64) },
    { ...base, schemaVersion: 3, profileDigest, modelRevision: 'not-approved' },
    { ...base, schemaVersion: 3, profileDigest, task: 'image.ocr' },
  ]) {
    claim = bad
    await assert.rejects(client.claim(signal), { code: 'REQUEST_FAILED' })
  }
  claim = { ...base, schemaVersion: 3, profileDigest }
  const missingDigest = { ...base, schemaVersion: 3 }
  assert.throws(() => client.input(missingDigest, signal), { code: 'REQUEST_FAILED' })
  const noCatalog = new NativeWorkerClient('https://example.test/worker/v2/ai', 'ai', 'fixture')
  await assert.rejects(noCatalog.claim(signal), { code: 'REQUEST_FAILED' })
  const job = await client.claim(signal)
  assert.ok(job)
  const result = { faces: [] }
  assert.throws(() => client.complete(job, { schemaVersion: 2, result }, signal), { code: 'INVALID_REQUEST' })
  await client.complete(job, { schemaVersion: 3, result }, signal)
  assert.deepEqual(requests.at(-1), { schemaVersion: 3, result })
})

test('media accepts empty HTTP 204 responses and a v2 base', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://example.test/api/worker/v2/media/heartbeat')
    return new Response(null, { status: 204 })
  })
  const client = new NativeWorkerClient('https://example.test/api/worker/v2', 'media', 'token')
  assert.deepEqual(await client.heartbeat({ concurrency: 1, formats: ['image/jpeg'] }, new AbortController().signal), {})
})
