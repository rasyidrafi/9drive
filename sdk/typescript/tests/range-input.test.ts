import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { spyOnFetch } from './fetch-spy.ts'
import { ProcessingWorkerClient } from '../src/client.ts'
import { processProcessingJob } from '../src/runner.ts'
import type { ProcessingWorkerClientLike } from '../src/runner.ts'

const signal = new AbortController().signal
const job = { id: 'job', task: 'ai.preview' as const, leaseToken: 'lease', params: { inputMode: 'range', sizeBytes: 10 }, inputBytes: '10' }

test('claim is opt-in and range responses must match exactly', async () => {
  const calls: RequestInit[] = []
  let response = new Response('{"job":null}')
  const fetchSpy = spyOnFetch(async (url, init) => {
    calls.push(init ?? {})
    if (String(url).endsWith('/input')) return Response.json({
      url: 'https://storage.test/key?X-Amz-Signature=test&X-Amz-SignedHeaders=host%3Bif-match%3Brange', etag: '"v1"',
    }, { headers: { 'X-9Drive-Input': 's3' } })
    if (String(url).startsWith('https://storage.test/')) {
      assert.equal(new Headers(init?.headers).has('authorization'), false)
      assert.equal(new Headers(init?.headers).get('if-match'), '"v1"')
      response.headers.set('etag', '"v1"')
    }
    return response
  })
  try {
    const client = new ProcessingWorkerClient('https://example.com', 'token')
    await client.claim(signal)
    assert.equal(calls.at(-1)?.body, '{}')
    response = new Response('{"job":null}')
    await client.claim(signal, '10737418240')
    assert.equal(calls.at(-1)?.body, '{"maxInputBytes":"10737418240"}')
    response = new Response('abc', { status: 200, headers: { 'Content-Range': 'bytes 1-3/10' } })
    assert.equal((await client.readRange(job, { start: 1, end: 3, total: 10, signal })).toString(), 'abc')
    assert.equal(new Headers(calls.at(-1)?.headers).get('range'), 'bytes=1-3')
    response = new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/10' } })
    await assert.rejects(client.readRange(job, { start: 1, end: 3, total: 10, signal }))
    await assert.rejects(client.readRange(job, { start: 0, end: 1048576, total: 2000000, signal }))
  } finally { fetchSpy.mockRestore() }
})

test('range engine requires capability and enforces request budget', async () => {
  let failed = 0
  let completed = 0
  let reads = 0
  const client: ProcessingWorkerClientLike = {
    heartbeat: async () => {}, claim: async () => null, renew: async () => {},
    downloadInput: async () => { throw new Error('unexpected download') },
    readRange: async () => { reads++; return Buffer.from('a') },
    uploadOutput: async () => {}, complete: async () => { completed++ }, fail: async () => { failed++ },
  }
  const engine = async ({ rangeInput }: import('../src/runner.ts').ProcessingEngineOptions) => {
    assert.ok(rangeInput)
    for (let i = 0; i < 12; i++) await rangeInput.read({ start: 0, end: 0, total: 10, signal })
    assert.throws(() => rangeInput.read({ start: 0, end: 0, total: 10, signal }))
    return {}
  }
  await processProcessingJob(client, { job, signal, options: { engines: { 'ai.preview': engine } } })
  assert.equal(failed, 1)
  await processProcessingJob(client, { job, signal, options: { engines: { 'ai.preview': engine }, capabilities: { tasks: [{ task: 'ai.preview', rangeInput: true }] } } })
  assert.equal(completed, 1)
  assert.equal(reads, 12)
})
