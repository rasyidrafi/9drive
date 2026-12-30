import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import {
  CompressionWorkerClient,
  CompressionWorkerError,
  type CompressionJob,
  type CompressionOutputDeclaration,
  type CompressionSkipReason,
  type CompressionTask,
} from '../src/modules/compressor/client.js'
import {
  processCompressionJob,
  runCompressionWorker,
  type CompressionEngine,
  type CompressionEngineResult,
  type CompressionRunnerOptions,
  type CompressionWorkerClientLike,
} from '../src/modules/compressor/runner.js'

const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#b06432' } }).png({ compressionLevel: 0 }).toBuffer()
const chunks = [png.subarray(0, 8)]
for (let pos = 8; pos < png.length;) {
  const end = pos + 12 + png.readUInt32BE(pos)
  if (png.toString('ascii', pos + 4, pos + 8) !== 'pHYs') chunks.push(png.subarray(pos, end))
  pos = end
}
const fixtureSource = Buffer.concat(chunks)
const fixtureWebp = await sharp(fixtureSource).webp({ lossless: true }).toBuffer()
const fixtureAvif = await sharp(fixtureSource).avif({ quality: 75 }).toBuffer()
const fixtureJob = (overrides: Partial<CompressionJob> = {}) => job({ sizeBytes: String(fixtureSource.length), ...overrides })

function job(overrides: Partial<CompressionJob> = {}): CompressionJob {
  return {
    id: 'job-1',
    task: 'image.compress',
    mimeType: 'image/png',
    sizeBytes: '1000',
    leaseToken: 'lease-for-test-only',
    ...overrides,
  }
}

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-compressor-runner-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function within<T>(promise: Promise<T>, timeout = 2_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeout)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

interface Calls {
  renewed: CompressionJob[]
  skipped: Array<[string, CompressionSkipReason]>
  failed: CompressionJob[]
  uploads: Array<[CompressionJob, string, CompressionOutputDeclaration]>
  completed: CompressionJob[]
  heartbeats: CompressionTask[][]
}

function stubClient(overrides: Partial<CompressionWorkerClientLike> = {}, input = Buffer.from('source-bytes')) {
  const calls: Calls = { renewed: [], skipped: [], failed: [], uploads: [], completed: [], heartbeats: [] }
  const client: CompressionWorkerClientLike = {
    heartbeat: async tasks => { calls.heartbeats.push([...tasks]) },
    claim: async () => null,
    renew: async item => { calls.renewed.push(item) },
    downloadInput: async ({ destination }) => { await writeFile(destination, input) },
    skip: async ({ job: item, reason }) => { calls.skipped.push([item.id, reason]) },
    fail: async ({ job: item }) => { calls.failed.push(item) },
    openOutput: async () => ({ offset: 0, chunkSize: 1024 }),
    putOutput: async () => 0,
    uploadOutput: async ({ job: item, filePath, declaration }) => { calls.uploads.push([item, filePath, declaration]) },
    complete: async item => { calls.completed.push(item) },
    ...overrides,
  }
  return { calls, client }
}

test('processCompressionJob encodes, hashes the exact output and completes with a clean private workspace', async () => {
  const workRoot = await temporary()
  const seen: { input?: string; output?: string; inputBytes?: Buffer } = {}
  const engine: CompressionEngine = async (input, { output, signal }) => {
    assert.equal(signal.aborted, false)
    seen.input = input
    seen.output = output
    seen.inputBytes = await readFile(input)
    assert.notEqual(input, output)
    assert.ok(input.startsWith(workRoot))
    assert.ok(output.startsWith(workRoot))
    // 100 of 1000 bytes is within the 5% rule.
    await writeFile(output, fixtureWebp)
    return 'encoded'
  }
  const { calls, client } = stubClient({}, fixtureSource)
  await processCompressionJob(client, {
    job: fixtureJob(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 1_000 },
  })
  assert.deepEqual(seen.inputBytes, fixtureSource)
  assert.deepEqual(calls.skipped, [])
  assert.deepEqual(calls.failed, [])
  assert.equal(calls.uploads.length, 1)
  const [uploadedJob, uploadedPath, declaration] = calls.uploads[0]!
  assert.equal(uploadedJob.id, 'job-1')
  assert.equal(uploadedPath, seen.output)
  assert.equal(declaration.sizeBytes, String(fixtureWebp.length))
  assert.equal(declaration.mimeType, 'image/webp')
  assert.equal(declaration.sha256, createHash('sha256').update(fixtureWebp).digest('hex'))
  assert.deepEqual(calls.completed.map(item => item.id), ['job-1'])
  assert.deepEqual(await readdir(workRoot), [])
})

test('one normalized output is uploaded with its selected MIME and validated as a conversion', async () => {
  const workRoot = await temporary()
  const { calls, client } = stubClient({}, fixtureSource)
  let runs = 0
  const engine: CompressionEngine = async (_input, { output }) => {
    runs++
    await writeFile(output, fixtureAvif)
    return { normalized: 'image/avif' }
  }
  await processCompressionJob(client, {
    job: fixtureJob(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine } },
  })
  assert.equal(runs, 1)
  assert.equal(calls.uploads.length, 1)
  assert.equal(calls.uploads[0]?.[2].mimeType, 'image/avif')
  assert.deepEqual(calls.completed, [{ ...fixtureJob(), normalized: true, repaired: false, partialFrames: undefined,
    sourceDigest: createHash('sha256').update(fixtureSource).digest('hex'), outputDigest: createHash('sha256').update(fixtureAvif).digest('hex') }])
})

test('unsupported and insufficient results are skipped with the exact reason and no retry', async () => {
  for (const result of ['unsupported', 'insufficient'] as const) {
    const workRoot = await temporary()
    const { calls, client } = stubClient()
    const engine: CompressionEngine = async () => result
    await processCompressionJob(client, {
      job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 1_000 },
    })
    assert.deepEqual(calls.skipped, [['job-1', result]])
    assert.deepEqual(calls.failed, [])
    assert.deepEqual(calls.uploads, [])
    assert.deepEqual(calls.completed, [])
    assert.deepEqual(await readdir(workRoot), [])
  }
})

test('engine failures, invalid results and insufficient output report fail or skip exactly once', async () => {
  const cases: Array<{ result: CompressionEngineResult | Error; expectFail: boolean; expectSkip?: CompressionSkipReason }> = [
    { result: new Error('secret internal detail lease-for-test-only'), expectFail: true },
    { result: 'surprise' as CompressionEngineResult, expectFail: true },
  ]
  for (const item of cases) {
    const workRoot = await temporary()
    const { calls, client } = stubClient()
    const engine: CompressionEngine = async () => {
      if (item.result instanceof Error) throw item.result
      return item.result as CompressionEngineResult
    }
    await processCompressionJob(client, {
      job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 1_000 },
    })
    assert.deepEqual(calls.failed.map(entry => entry.id), ['job-1'])
    assert.deepEqual(calls.skipped, [])
    assert.deepEqual(calls.uploads, [])
    assert.deepEqual(calls.completed, [])
    assert.deepEqual(await readdir(workRoot), [])
  }

  // An engine claiming 'encoded' above the 5% threshold is skipped, not uploaded.
  {
    const workRoot = await temporary()
    const { calls, client } = stubClient()
    const engine: CompressionEngine = async (_input, { output }) => {
      await writeFile(output, Buffer.alloc(951)) // 951 * 100 > 1000 * 95, still within output size cap
      return 'encoded'
    }
    await processCompressionJob(client, {
      job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 1_000 },
    })
    assert.deepEqual(calls.skipped, [['job-1', 'insufficient']])
    assert.deepEqual(calls.failed, [])
    assert.deepEqual(calls.uploads, [])
    assert.deepEqual(await readdir(workRoot), [])
  }

  // A missing output after 'encoded' is a failure, not a completion.
  {
    const workRoot = await temporary()
    const { calls, client } = stubClient()
    const engine: CompressionEngine = async () => 'encoded'
    await processCompressionJob(client, {
      job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 1_000 },
    })
    assert.deepEqual(calls.failed.map(item => item.id), ['job-1'])
    assert.deepEqual(calls.skipped, [])
    assert.deepEqual(calls.completed, [])
    assert.deepEqual(await readdir(workRoot), [])
  }
})

test('periodic lease renewal keeps the job alive during long work', async () => {
  const workRoot = await temporary()
  const { calls, client } = stubClient({}, fixtureSource)
  const engine: CompressionEngine = async (_input, { output, signal }) => {
    await sleep(60)
    assert.equal(signal.aborted, false)
    await writeFile(output, fixtureWebp)
    return 'encoded'
  }
  await processCompressionJob(client, {
    job: fixtureJob(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 10 },
  })
  assert.ok(calls.renewed.length >= 2, `renewals=${calls.renewed.length}`)
  assert.deepEqual(calls.completed.map(item => item.id), ['job-1'])
  assert.deepEqual(await readdir(workRoot), [])
})

test('lost renewal cancels the engine, suppresses upload and reports, and cleans up', async () => {
  const workRoot = await temporary()
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  let renewals = 0
  const { calls, client } = stubClient({
    renew: async () => {
      // Lose the lease during encoding, not while a slow runner stages input.
      await running
      renewals++
      throw new CompressionWorkerError('LEASE_LOST')
    },
  })
  let aborted = false
  const engine: CompressionEngine = async (_input, { output, signal }) => {
    started()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    aborted = signal.aborted
    await writeFile(output, Buffer.alloc(100))
    return 'encoded'
  }
  const processing = processCompressionJob(client, {
    job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 5 },
  })
  await within(running)
  await within(processing)
  assert.equal(aborted, true)
  assert.equal(renewals, 1)
  assert.deepEqual(calls.skipped, [])
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.uploads, [])
  assert.deepEqual(calls.completed, [])
  assert.deepEqual(await readdir(workRoot), [])
})

test('shutdown aborts active work and reports nothing, and a hanging renewal cannot block return', async () => {
  const workRoot = await temporary()
  const { calls, client } = stubClient({
    renew: async (_item, signal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new Error('aborted')
    },
  })
  const controller = new AbortController()
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  let aborted = false
  const engine: CompressionEngine = async (_input, { output, signal }) => {
    started()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    aborted = signal.aborted
    await writeFile(output, Buffer.alloc(100))
    return 'encoded'
  }
  const processing = processCompressionJob(client, {
    job: job(), signal: controller.signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 5 },
  })
  await within(running)
  controller.abort()
  await within(processing, 500)
  assert.equal(aborted, true)
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.skipped, [])
  assert.deepEqual(calls.completed, [])
  assert.deepEqual(await readdir(workRoot), [])
})

test('lease loss keeps the job directory until the aborted encoder has finished cleanup', async () => {
  const workRoot = await temporary()
  const started = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const close = Promise.withResolvers<void>()
  const { calls, client } = stubClient({
    renew: async () => {
      await started.promise
      throw new CompressionWorkerError('LEASE_LOST')
    },
  })
  const engine: CompressionEngine = async (_input, { signal }) => {
    signal.addEventListener('abort', () => stopped.resolve(), { once: true })
    started.resolve()
    await close.promise
    throw new Error('encoder stopped')
  }
  const processing = processCompressionJob(client, {
    job: job(), signal: new AbortController().signal, options: { workRoot, engines: { image: engine }, renewIntervalMs: 5 },
  })
  try {
    await within(stopped.promise)
    const state = await Promise.race([processing.then(() => 'released'), sleep(30).then(() => 'waiting')])
    assert.equal(state, 'waiting')
    assert.equal((await readdir(workRoot)).length, 1)
  } finally {
    close.resolve()
    await within(processing)
  }
  assert.deepEqual(await readdir(workRoot), [])
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.uploads, [])
  assert.deepEqual(calls.completed, [])
})

test('runCompressionWorker advertises only enabled tasks, retries failures, processes serially and stops cleanly', async () => {
  const workRoot = await temporary()
  let heartbeats = 0
  let claims = 0
  let finishedA!: () => void
  const done = new Promise<void>(resolve => { finishedA = resolve })
  const events: string[] = []
  const { calls, client } = stubClient({
    heartbeat: async tasks => {
      heartbeats++
      calls.heartbeats.push([...tasks])
      if (heartbeats === 1) throw new Error('temporary heartbeat failure')
    },
    claim: async () => {
      claims++
      if (claims === 1) throw new Error('temporary claim failure')
      if (claims === 2) return fixtureJob({ id: 'job-a' })
      return null
    },
    complete: async item => {
      calls.completed.push(item)
      events.push(`complete:${item.id}`)
      finishedA()
    },
  }, fixtureSource)
  let active = 0, maxActive = 0
  const engine: CompressionEngine = async (_input, { output }) => {
    events.push('engine')
    active++
    maxActive = Math.max(maxActive, active)
    try {
      await sleep(20)
      await writeFile(output, fixtureWebp)
      return 'encoded'
    } finally { active-- }
  }
  const controller = new AbortController()
  const worker = runCompressionWorker(client, {
    signal: controller.signal,
    workRoot, tasks: ['image.compress'], engines: { image: engine },
    heartbeatMs: 10, idlePollMs: 5, errorPollMs: 5, renewIntervalMs: 1_000,
  })
  await within(done)
  await sleep(15)
  controller.abort()
  await within(worker, 500)
  assert.ok(heartbeats >= 2)
  assert.ok(claims >= 3)
  assert.equal(maxActive, 1)
  assert.deepEqual(calls.heartbeats[0], ['image.compress'])
  assert.deepEqual(calls.completed.map(item => item.id), ['job-a'])
  assert.deepEqual(events, ['engine', 'complete:job-a'])
  assert.deepEqual(await readdir(workRoot), [])
})

test('runCompressionWorker fails an unexpected unadvertised task and rejects invalid task configuration', async () => {
  const workRoot = await temporary()
  let claimed = false
  const { calls, client } = stubClient({
    claim: async () => {
      if (claimed) return null
      claimed = true
      return job({ id: 'video-job', task: 'video.compress', mimeType: 'video/mp4' })
    },
  })
  let imageRuns = 0, videoRuns = 0
  const controller = new AbortController()
  const worker = runCompressionWorker(client, {
    signal: controller.signal,
    workRoot, tasks: ['image.compress'],
    engines: {
      image: async (_input, { output }) => { imageRuns++; await writeFile(output, Buffer.alloc(100)); return 'encoded' },
      video: async (_input, { output }) => { videoRuns++; await writeFile(output, Buffer.alloc(100)); return 'encoded' },
    },
    heartbeatMs: 1_000, idlePollMs: 1_000, errorPollMs: 1_000, renewIntervalMs: 1_000,
  })
  for (let i = 0; i < 100 && calls.failed.length === 0; i++) await sleep(5)
  controller.abort()
  await within(worker, 500)
  assert.deepEqual(calls.failed.map(item => item.id), ['video-job'])
  assert.deepEqual(calls.skipped, [])
  assert.equal(imageRuns, 0)
  assert.equal(videoRuns, 0)
  assert.equal(calls.completed.length, 0)
  assert.deepEqual(await readdir(workRoot), [])

  const signal = new AbortController().signal
  await assert.rejects(runCompressionWorker(client, { signal, tasks: [] }), { code: 'INVALID_JOB' })
  await assert.rejects(runCompressionWorker(client, { signal, tasks: ['image.thumbnail' as CompressionTask] }), { code: 'INVALID_JOB' })
  await assert.rejects(runCompressionWorker(client, {
    signal,
    tasks: ['video.compress'], engines: { image: async () => 'encoded' },
  }), { code: 'INVALID_JOB' })
})

for (const normalized of [true, false]) test(`HTTP worker: signed transfer and ${normalized ? 'normalized' : 'strict'} completion`, async () => {
  const workRoot = await temporary()
  const source = fixtureSource
  const output = normalized ? fixtureAvif : fixtureWebp
  const outputHash = createHash('sha256').update(output).digest('hex')
  const sessionChunk = 7
  let received = 0
  let pending = 0
  let uploads = 0
  let completed = 0
  let claims = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = Object.assign(async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof request === 'string' ? request : request instanceof URL ? request.href : request.url)
    if (url.hostname !== 'storage.example.test') return await originalFetch(request, init)
    assert.equal(new Headers(init?.headers).has('authorization'), false)
    assert.equal(init?.redirect, 'error')
    if (init?.method !== 'PUT') {
      const verifying = url.pathname === '/output'
      const etag = verifying ? '"output-etag"' : '"source-etag"'
      const bytes = verifying ? output : source
      assert.equal(new Headers(init?.headers).get('if-match'), etag)
      return new Response(bytes, { headers: { etag, 'content-length': String(bytes.length) } })
    }
    const body = Buffer.from(init.body as Uint8Array)
    assert.deepEqual(body, output.subarray(received, received + body.length))
    pending = body.length
    uploads++
    return new Response(null, { status: 200 })
  }, { preconnect: originalFetch.preconnect }) as typeof fetch
  onTestFinished(() => { globalThis.fetch = originalFetch })
  const serverErrors: unknown[] = []
  const server = createServer((req, res) => { void (async () => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    assert.equal(req.headers.authorization, 'Bearer test-token')
    if (path === '/heartbeat') {
      const heartbeat = JSON.parse(body.toString())
      assert.equal(heartbeat.protocolVersion, 2)
      assert.deepEqual(heartbeat.capabilities.tasks, ['image.compress'])
      assert.equal(heartbeat.capabilities.concurrency, 1)
      assert.equal(typeof heartbeat.capabilities.resources.activeJobs, 'number')
      assert.ok(heartbeat.capabilities.resources.hostId)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else if (path === '/claim') {
      claims++
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        job: claims === 1 ? { id: 'wire-job', task: 'image.compress', mimeType: 'image/png',
          sizeBytes: String(source.length), leaseToken: 'wire-lease', directS3: true } : null,
      }))
    } else {
      assert.equal(req.headers['x-worker-lease'], 'wire-lease')
      if (path === '/jobs/wire-job/renew') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      } else if (path === '/jobs/wire-job/direct') {
        const ticket = JSON.parse(body.toString())
        if (ticket.action === 'verify') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            url: 'https://storage.example.test/output?X-Amz-Signature=test&X-Amz-SignedHeaders=host%3Bif-match',
            etag: '"output-etag"', sizeBytes: String(output.length), sha256: outputHash,
          }))
        } else if (ticket.action === 'ack') {
          assert.equal(ticket.offset, String(received))
          received += pending
          pending = 0
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(received) }))
        } else {
          if (ticket.action === 'part') assert.equal(ticket.offset, String(received))
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            url: 'https://storage.example.test/object?X-Amz-Signature=test', etag: '"source-etag"',
          }))
        }
      } else if (path === '/jobs/wire-job/output' && req.method === 'POST') {
        const decl = JSON.parse(body.toString())
        assert.deepEqual(decl, { sizeBytes: String(output.length), mimeType: normalized ? 'image/avif' : 'image/webp', sha256: outputHash })
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          offset: String(received), chunkSize: sessionChunk,
        }))
      } else if (path === '/jobs/wire-job/complete') {
        assert.equal(received, output.length)
        assert.deepEqual(JSON.parse(body.toString()), { normalized, repaired: false,
          sourceDigest: createHash('sha256').update(source).digest('hex'), outputDigest: outputHash })
        completed++
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      } else throw new Error(`unexpected ${req.method} ${path}`)
    }
  })().catch(error => {
    serverErrors.push(error)
    if (!res.headersSent) res.statusCode = 500
    res.end()
  }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const client = new CompressionWorkerClient(`http://127.0.0.1:${address.port}/worker/v2/compression`, 'test-token', {
    retryDelayMs: 1,
  })
  const controller = new AbortController()
  const engine: CompressionEngine = async (input, { output: target }) => {
    assert.deepEqual(await readFile(input), source)
    await writeFile(target, output)
    return normalized ? { normalized: 'image/avif' } : 'encoded'
  }
  const worker = runCompressionWorker(client, {
    signal: controller.signal,
    workRoot, tasks: ['image.compress'], engines: { image: engine },
    heartbeatMs: 10, idlePollMs: 5, errorPollMs: 5, renewIntervalMs: 1_000,
  })
  for (let i = 0; i < 400 && completed === 0; i++) await sleep(5)
  controller.abort()
  await within(worker, 1_000)
  assert.deepEqual(serverErrors, [])
  assert.equal(completed, 1)
  assert.equal(received, output.length)
  assert.ok(uploads > 1)
  assert.deepEqual(await readdir(workRoot), [])

  // The same server run with video disabled never advertises video in heartbeat.
})

test('a named video lease dispatches the advertised engine, never the default', async () => {
  const workRoot = await temporary()
  const { client, calls } = stubClient()
  const used: string[] = []
  const video: CompressionEngine = async () => { used.push('default'); return 'insufficient' }
  const efficient: CompressionEngine = async () => { used.push('efficient'); return 'insufficient' }
  const profiles = ['default', 'efficient'].map(id => ({ id, title: id, description: id }))
  for (const profileId of ['efficient', 'absent']) {
    await processCompressionJob(client, {
      job: job({ task: 'video.compress', mimeType: 'video/mp4', profileId }), signal: new AbortController().signal,
      options: { workRoot, capabilities: { profiles }, engines: { video, videos: new Map([['efficient', efficient]]) } },
    })
  }
  assert.deepEqual(used, ['efficient'])
  assert.equal(calls.failed.length, 1)
})
