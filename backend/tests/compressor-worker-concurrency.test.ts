import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { BigIntStatsFs, PathLike } from 'node:fs'
import sharp from 'sharp'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CompressionWorkerClient,
  CompressionWorkerError,
  type CompressionJob,
  type CompressionSkipReason,
} from '../src/modules/compressor/client.js'
import {
  runCompressionWorker,
  type CompressionEngine,
  type CompressionWorkerClientLike,
} from '../src/modules/compressor/runner.js'
import { loadConfiguration } from '../src/scripts/compression-worker.js'
import { supportsCompression } from '../src/modules/compression/capabilities.js'

function job(id: string): CompressionJob {
  return {
    id,
    task: 'image.compress',
    mimeType: 'image/png',
    sizeBytes: '1000',
    leaseToken: `lease-${id}`,
  }
}

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-compressor-concurrency-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function within<T>(promise: Promise<T>, timeout = 2_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeout)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

async function eventually(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('timed out')
}

interface Calls {
  advertised: Array<number | undefined>
  renewed: string[]
  skipped: Array<[string, CompressionSkipReason]>
  failed: string[]
  completed: string[]
}

function stubClient(overrides: Partial<CompressionWorkerClientLike> = {}) {
  const calls: Calls = { advertised: [], renewed: [], skipped: [], failed: [], completed: [] }
  const client: CompressionWorkerClientLike = {
    heartbeat: async (_tasks, request) => {
      calls.advertised.push('signal' in request ? request.concurrency : undefined)
    },
    claim: async () => null,
    renew: async item => { calls.renewed.push(item.id) },
    downloadInput: async ({ job: item, destination }) => { await writeFile(destination, item.id) },
    skip: async ({ job: item, reason }) => { calls.skipped.push([item.id, reason]) },
    fail: async ({ job: item }) => { calls.failed.push(item.id) },
    openOutput: async () => ({ offset: 0, chunkSize: 1024 }),
    putOutput: async () => 0,
    uploadOutput: async () => undefined,
    complete: async item => { calls.completed.push(item.id) },
    ...overrides,
  }
  return { calls, client }
}

test('heartbeats narrow and restore compressor eligibility as scratch space changes', async () => {
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const capacity = [1000n, 500n, 0n, 1000n]
  const reports: unknown[] = []
  const fs: { statfs: (path: PathLike, options: { bigint: true }) => Promise<BigIntStatsFs> } = await import('node:fs/promises')
  spyOn(fs, 'statfs').mockImplementation(async () => ({
    type: 0n, bsize: 1n, blocks: 0n, bfree: 0n, bavail: 268_435_456n + 4n * capacity[reports.length], files: 0n, ffree: 0n,
  }))
  const { client } = stubClient({
    heartbeat: async (_, request) => {
      if ('signal' in request) reports.push(request.capabilities)
      if (reports.length === capacity.length) controller.abort()
    },
  })
  await within(runCompressionWorker(client, {
    signal: controller.signal, heartbeatMs: 10, concurrency: 1,
    capabilities: { maxInputBytes: { 'image.compress': '800' } },
  }))
  const eligible = (originalBytes: bigint) => reports.map(report => supportsCompression(report, {
    task: 'image.compress', mimeType: 'image/png', originalBytes,
  }))
  assert.deepEqual(eligible(800n), [true, false, false, true])
  assert.deepEqual(eligible(500n), [true, true, false, true])
  assert.deepEqual(eligible(801n), [false, false, false, false])
})

test('concurrency is optional, bounded 1..4 and advertised only when configured', async () => {
  const base = await loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'token',
  } as NodeJS.ProcessEnv)
  assert.deepEqual(base, {
    apiUrl: 'http://backend:4000/worker/v2/compression',
    token: 'token',
    tasks: ['image.compress'],
  })

  for (const value of ['1', '2', '3', '4']) {
    const config = await loadConfiguration({
      COMPRESSION_WORKER_TOKEN: 'token',
      COMPRESSION_CONCURRENCY: value,
    } as NodeJS.ProcessEnv)
    assert.equal(config.concurrency, Number(value))
  }
  const blank = await loadConfiguration({
    COMPRESSION_WORKER_TOKEN: 'token',
    COMPRESSION_CONCURRENCY: '  ',
  } as NodeJS.ProcessEnv)
  assert.equal(blank.concurrency, undefined)
  for (const value of ['0', '5', '1.5', '-2', 'abc']) {
    await assert.rejects(loadConfiguration({
      COMPRESSION_WORKER_TOKEN: 'token',
      COMPRESSION_CONCURRENCY: value,
    } as NodeJS.ProcessEnv), /concurrency/i)
  }

  const payloads: unknown[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    assert.equal((req.url ?? '').replace('/worker/v2/compression', ''), '/heartbeat')
    assert.equal(req.headers.authorization, 'Bearer test-token')
    payloads.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const client = new CompressionWorkerClient(`http://127.0.0.1:${address.port}/worker/v2/compression`, 'test-token')
  const signal = new AbortController().signal
  await client.heartbeat(['image.compress'], signal)
  await client.heartbeat(['image.compress'], { signal, concurrency: 3 })
  await assert.rejects(client.heartbeat(['image.compress'], { signal, concurrency: 5 }), { code: 'INVALID_JOB' })
  await assert.rejects(client.heartbeat(['image.compress'], { signal, concurrency: 1.5 }), { code: 'INVALID_JOB' })
  assert.deepEqual(payloads, [
    { protocolVersion: 2, capabilities: { tasks: ['image.compress'], concurrency: 1 } },
    { protocolVersion: 2, capabilities: { tasks: ['image.compress'], concurrency: 3 } },
  ])

  const { client: unusedClient } = stubClient()
  for (const concurrency of [0, 5, 1.5]) {
    await assert.rejects(runCompressionWorker(unusedClient, { signal, concurrency }), { code: 'INVALID_JOB' })
  }
})

test('configured concurrency runs independent jobs with separate leases and survives one lease loss', async () => {
  const workRoot = await temporary()
  const source = await sharp({ create: { width: 128, height: 128, channels: 3, background: '#b06432' } })
    .png({ compressionLevel: 0 }).toBuffer()
  const candidate = await sharp(source).webp({ lossless: true }).toBuffer()
  const queue = [job('job-a'), job('job-b')].map(item => ({ ...item, sizeBytes: String(source.length) }))
  const inputs = new Map<string, string>()
  const startedA = Promise.withResolvers<void>()
  const startedB = Promise.withResolvers<void>()
  const abortedA = Promise.withResolvers<void>()
  const { calls, client } = stubClient({
    claim: async () => queue.shift() ?? null,
    downloadInput: async ({ destination, job: item }) => {
      inputs.set(destination, item.id)
      await writeFile(destination, source)
    },
    renew: async item => {
      calls.renewed.push(item.id)
      if (item.id === 'job-a') {
        await Promise.all([startedA.promise, startedB.promise])
        throw new CompressionWorkerError('LEASE_LOST')
      }
    },
  })
  let active = 0
  let maxActive = 0
  let leaseLostAborted = false
  let siblingAborted: boolean | undefined
  const engine: CompressionEngine = async (input, { output, signal }) => {
    const id = inputs.get(input)
    assert.deepEqual(await readFile(input), source)
    active++
    maxActive = Math.max(maxActive, active)
    try {
      if (id === 'job-a') {
        startedA.resolve()
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        leaseLostAborted = signal.aborted
        abortedA.resolve()
        throw new Error('aborted after lease loss')
      }
      startedB.resolve()
      await startedA.promise
      await abortedA.promise
      await sleep(20)
      siblingAborted = signal.aborted
      await writeFile(output, candidate)
      return { normalized: 'image/webp' }
    } finally {
      active--
    }
  }
  const controller = new AbortController()
  const worker = runCompressionWorker(client, {
    signal: controller.signal,
    workRoot,
    tasks: ['image.compress'],
    engines: { image: engine },
    concurrency: 2,
    heartbeatMs: 10,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 2,
  })
  try {
    await within(eventually(() => calls.completed.includes('job-b') && calls.advertised.includes(2)))
  } finally {
    controller.abort()
    await within(worker, 1_000)
  }
  assert.equal(maxActive, 2)
  assert.equal(leaseLostAborted, true)
  assert.equal(siblingAborted, false)
  assert.ok(calls.renewed.includes('job-a') && calls.renewed.includes('job-b'), calls.renewed.join(','))
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.skipped, [])
  assert.deepEqual(calls.completed, ['job-b'])
  assert.ok(calls.advertised.length > 0 && calls.advertised.every(value => value === 2))
  assert.deepEqual(await readdir(workRoot), [])
})

test('shutdown aborts all concurrent jobs without reports or leaked scratch files', async () => {
  const workRoot = await temporary()
  const queue = [job('job-a'), job('job-b')]
  const { calls, client } = stubClient({
    claim: async () => queue.shift() ?? null,
  })
  const bothStarted = Promise.withResolvers<void>()
  let started = 0
  let aborted = 0
  const engine: CompressionEngine = async (_input, { output, signal }) => {
    started++
    if (started === 2) bothStarted.resolve()
    await new Promise<void>(resolve => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
    if (signal.aborted) aborted++
    await writeFile(output, Buffer.alloc(100))
    return 'encoded'
  }
  const controller = new AbortController()
  const worker = runCompressionWorker(client, {
    signal: controller.signal,
    workRoot,
    tasks: ['image.compress'],
    engines: { image: engine },
    concurrency: 2,
    heartbeatMs: 10,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 1_000,
  })
  await within(bothStarted.promise)
  controller.abort()
  await within(worker, 1_000)
  assert.equal(started, 2)
  assert.equal(aborted, 2)
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.skipped, [])
  assert.deepEqual(calls.completed, [])
  assert.deepEqual(await readdir(workRoot), [])
})

afterEach(() => { mock.restore() })
