import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'bun:test'
import { runProcessingWorker } from '../src/runner.ts'
import type { ProcessingWorkerClientLike } from '../src/runner.ts'

const job = { id: 'job', task: 'image.rendition' as const, leaseToken: 'lease', params: {}, inputBytes: '8' }

test('reserves concurrent scratch and rejects over-budget input and output', async () => {
  const workRoot = await mkdtemp(join(tmpdir(), 'sdk-scratch-test-'))
  const stop = new AbortController()
  const limits: Array<string | undefined> = []
  const failed: string[] = []
  const downloads: string[] = []
  const completed: string[] = []
  const firstComplete = Promise.withResolvers<void>()
  let uploads = 0
  const client: ProcessingWorkerClientLike = {
    heartbeat: async () => {},
    claim: async (signal, limit) => {
      limits.push(limit)
      if (limits.length === 1) return job
      if (limits.length === 2) return { ...job, id: 'oversized-input', inputBytes: '9' }
      if (limits.length === 3) {
        await Promise.race([firstComplete.promise, new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })])
        return { ...job, id: 'oversized-output' }
      }
      return null
    },
    renew: async () => {},
    downloadInput: async ({ job }) => { downloads.push(job.id) },
    uploadOutput: async () => { uploads++ },
    complete: async value => {
      completed.push(value.id)
      firstComplete.resolve()
    },
    fail: async value => {
      failed.push(value.id)
      if (value.id === 'oversized-output') stop.abort()
    },
  }
  try {
    await runProcessingWorker(client, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2_000)]),
      concurrency: 2,
      tasks: ['image.rendition'],
      workRoot,
      scratchBytes: 32n,
      scratchOutputBytes: 8n,
      idlePollMs: 1,
      errorPollMs: 1,
      engines: { 'image.rendition': async ({ outputDir, scratchOutputBytes, input }) => {
        assert.equal(scratchOutputBytes, 8n)
        await writeFile(join(outputDir, 'result.webp'), new Uint8Array(downloads.length === 1 ? 8 : 9))
        assert.ok(input.startsWith(workRoot))
        return {}
      } },
    })
    assert.deepEqual(limits.slice(0, 3), ['8', '8', '8'])
    assert.deepEqual(failed, ['oversized-input', 'oversized-output'])
    assert.deepEqual(downloads, ['job', 'oversized-output'])
    assert.deepEqual(completed, ['job'])
    assert.equal(uploads, 1)
    assert.deepEqual(await readdir(workRoot), [])
  } finally {
    await rm(workRoot, { recursive: true, force: true })
  }
})

test('never claims when a slot cannot fit output headroom plus input', async () => {
  let claims = 0
  const client: ProcessingWorkerClientLike = {
    heartbeat: async () => {},
    claim: async () => { claims++; return null },
    renew: async () => {},
    downloadInput: async () => {},
    uploadOutput: async () => {},
    complete: async () => {},
    fail: async () => {},
  }
  await runProcessingWorker(client, {
    signal: AbortSignal.timeout(50),
    tasks: ['image.rendition'],
    scratchBytes: 8n,
    scratchOutputBytes: 8n,
    idlePollMs: 1,
    engines: { 'image.rendition': async () => ({}) },
  })
  assert.equal(claims, 0)
})
