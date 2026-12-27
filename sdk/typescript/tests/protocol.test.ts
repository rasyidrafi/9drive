import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { ProcessingWorkerClient } from '../src/client.ts'
import {
  ProcessingWorkerError,
  claimFrom,
  normalizeResources,
  normalizeTasks,
  renewBody,
} from '../src/protocol.ts'

test('processing SDK validates tasks, resources, renew progress and claims', () => {
  assert.deepEqual(normalizeTasks(['image.rendition', 'video.frame']), [
    'image.rendition',
    'video.frame',
  ])
  for (const bad of [[], ['image.thumbnail'], ['image.rendition', 'image.rendition']]) {
    assert.throws(
      () => normalizeTasks(bad),
      (error: unknown) => error instanceof ProcessingWorkerError && error.code === 'INVALID_JOB',
    )
  }
  assert.deepEqual(normalizeResources({ cpuPercent: 12.5, memoryBytes: 1, hostId: 'host' }), {
    cpuPercent: 12.5,
    memoryBytes: 1,
    hostId: 'host',
  })
  assert.throws(() => normalizeResources({ cpuPercent: 101 }))
  assert.throws(() => normalizeResources({ unknown: 1 }))
  assert.deepEqual(renewBody({ progressPercent: 100, etaSeconds: 1 }), {
    progressPercent: 100,
    etaSeconds: 1,
  })
  assert.deepEqual(renewBody({}), {})
  assert.throws(() => renewBody({ progressPercent: 101 }))
  assert.throws(() => renewBody({ etaSeconds: 0 }))
  assert.equal(claimFrom({ job: null }), null)
  assert.deepEqual(
    claimFrom({
      job: {
        id: 'job-1',
        task: 'image.rendition',
        leaseToken: 'lease',
        params: { quality: 80 },
        inputBytes: '16',
        priority: 3,
      },
    }),
    {
      id: 'job-1',
      task: 'image.rendition',
      leaseToken: 'lease',
      params: { quality: 80 },
      inputBytes: '16',
      priority: 3,
    },
  )
  assert.throws(() => claimFrom({}))
})

test('processing SDK rejects unsafe client configuration', () => {
  assert.throws(
    () => new ProcessingWorkerClient('http://user:pass@localhost/', 'token'),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('ftp://localhost/', 'token'),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('http://localhost/', 'bad\ntoken'),
    /Invalid processing worker configuration/,
  )
})

test('artifact fixture result metadata is transported without claiming consumer validation', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../../processing-artifact-fixtures.json', import.meta.url), 'utf8'))
  const original = globalThis.fetch
  const bodies: unknown[] = []
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    return new Response('{}', { status: 200 })
  }
  try {
    const client = new ProcessingWorkerClient('https://example.com', 'token')
    for (const fixture of fixtures) {
      const job = { id: 'job-1', task: fixture.task, leaseToken: 'lease', params: {}, inputBytes: '1' }
      await client.complete(job, { result: fixture.result, signal: new AbortController().signal })
      assert.deepEqual(bodies.at(-1), { result: fixture.result })
    }
  } finally {
    globalThis.fetch = original
  }
})

test('processing lifecycle uses v2 envelope and lease header', async () => {
  const original = globalThis.fetch
  const calls: { url: string; init: RequestInit }[] = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response('{}', { status: 200 })
  }
  try {
    const client = new ProcessingWorkerClient('https://example.com', 'token')
    const signal = new AbortController().signal
    const job = { id: 'job-1', task: 'image.rendition' as const, leaseToken: 'lease', params: {}, inputBytes: '1' }
    await client.heartbeat(['image.rendition'], { signal, concurrency: 2 })
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
      protocolVersion: 2, capabilities: { tasks: ['image.rendition'], concurrency: 2 },
    })
    await client.cancel(job, signal)
    await client.retry(job, signal)
    for (const [index, action] of ['cancel', 'retry'].entries()) {
      const call = calls[index + 1]
      assert.ok(call.url.endsWith(`/jobs/job-1/${action}`))
      assert.equal(call.init.body, '{}')
      assert.equal(new Headers(call.init.headers).get('X-Worker-Lease'), 'lease')
    }
  } finally {
    globalThis.fetch = original
  }
})
