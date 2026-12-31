import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  ProcessingWorkerClient,
  ProcessingWorkerError,
  type ProcessingJob,
} from '../src/modules/processing-worker/client.js'
import {
  processProcessingJob,
  type ProcessingWorkerClientLike,
} from '../src/modules/processing-worker/runner.js'
import { spyOnFetch } from './fetch-spy.js'

const credential = 'processing-credential-for-test-only'
const leaseFor = (id: string) => `lease-token-${id}`

function addJob(id: string): ProcessingJob {
  return { id, task: 'video.rendition', leaseToken: leaseFor(id), params: {}, inputBytes: '4' }
}

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

async function temporary(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), '9drive-processing-video-pipeline-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function createOutputs(directory: string, names: readonly string[]) {
  const outputs: Array<{ name: string; filePath: string; data: Buffer; digest: string }> = []
  for (const [index, name] of names.entries()) {
    const filePath = join(directory, name)
    const data = Buffer.from(`${name}:${index}:output`)
    await writeFile(filePath, data)
    outputs.push({ name, filePath, data, digest: digest(data) })
  }
  return outputs
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function fixture(
  handler: (req: IncomingMessage, res: ServerResponse, path: string, raw: Buffer) => void | Promise<void>,
): Promise<{ url: string; errors: unknown[] }> {
  const errors: unknown[] = []
  const server = createServer((req, res) => {
    Promise.resolve()
      .then(async () => {
        const path = (req.url ?? '').replace('/worker/v2/processing', '')
        const raw = await readRequestBody(req)
        await handler(req, res, path, raw)
      })
      .catch((error: unknown) => {
        errors.push(error)
        if (!res.headersSent) res.statusCode = 500
        res.end()
      })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()))
    })
  })
  return { url: `http://127.0.0.1:${address.port}/worker/v2/processing`, errors }
}

function mockStorage(handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>) {
  const original = globalThis.fetch
  const spy = spyOnFetch(async (input, init) => {
    const url = new URL(String(input))
    if (url.hostname !== 'storage.invalid') return original(input, init)
    return await handler(url, init)
  })
  onTestFinished(() => spy.mockRestore())
  return spy
}

function abortReason(signal?: AbortSignal | null): unknown {
  return signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

function waitFor(promise: Promise<void>, signal?: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      },
      (error: unknown) => {
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function waitUntilAbort(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (!signal) return
    const onAbort = () => reject(abortReason(signal))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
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

async function within<T>(promise: Promise<T>, timeout = 2_000): Promise<T> {
  return await Promise.race([
    promise,
    sleep(timeout).then(() => {
      throw new Error('timed out')
    }),
  ])
}

async function outputBody(init: RequestInit | undefined): Promise<Buffer> {
  return Buffer.from(await new Response(init?.body).arrayBuffer())
}

function outputPath(path: string): { jobId: string; name: string } {
  const match = path.match(/^\/jobs\/([^/]+)\/output\/([^/]+)$/)
  assert.ok(match)
  return { jobId: decodeURIComponent(match[1]!), name: decodeURIComponent(match[2]!) }
}

function assertOldServerHeaders(req: IncomingMessage, jobId: string): void {
  assert.equal(req.headers.authorization, `Bearer ${credential}`)
  assert.equal(req.headers['x-worker-lease'], leaseFor(jobId))
}

test('video output publishing overlaps stages and bounds per-job work and process transfers', async () => {
  const directory = await temporary()
  const outputsA = await createOutputs(directory, ['a0.ts', 'a1.ts', 'a2.ts'])
  const outputsB = await createOutputs(directory, ['b0.ts', 'b1.ts', 'b2.ts'])
  const expected = new Map<string, Buffer>([
    ...outputsA.map(item => [`job-a/${item.name}`, item.data] as const),
    ...outputsB.map(item => [`job-b/${item.name}`, item.data] as const),
  ])
  const signs: Array<{ jobId: string; name: string }> = []
  const acks: Array<{ jobId: string; name: string }> = []
  const controlActive = new Map<string, number>()
  const controlMax = new Map<string, number>()
  const { url, errors } = await fixture(async (req, res, path, raw) => {
    const { jobId, name } = outputPath(path)
    assert.equal(req.method, 'POST')
    assertOldServerHeaders(req, jobId)
    const active = (controlActive.get(jobId) ?? 0) + 1
    controlActive.set(jobId, active)
    controlMax.set(jobId, Math.max(controlMax.get(jobId) ?? 0, active))
    try {
      const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      const data = expected.get(`${jobId}/${name}`)
      assert.ok(data)
      assert.equal(body.bytes, data.length)
      assert.equal(body.digest, digest(data))
      await sleep(2)
      if (body.action === 'sign') {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'bytes', 'digest'])
        signs.push({ jobId, name })
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          url: `https://storage.invalid/${encodeURIComponent(jobId)}/${encodeURIComponent(name)}?X-Amz-Signature=fixture`,
          headers: { 'Content-Type': 'video/mp2t', 'If-None-Match': '*' },
        }))
        return
      }
      assert.equal(body.action, 'ack')
      assert.deepEqual(Object.keys(body).sort(), ['action', 'bytes', 'digest'])
      acks.push({ jobId, name })
      res.writeHead(204).end()
    } finally {
      controlActive.set(jobId, active - 1)
    }
  })
  let releaseNew = false
  let heldKey: string | undefined
  const gates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const putStarted: string[] = []
  const putBodies = new Map<string, Buffer>()
  let activePuts = 0
  let maxActivePuts = 0
  mockStorage(async (storageUrl, init) => {
    const key = storageUrl.pathname.slice(1)
    const headers = new Headers(init?.headers)
    assert.equal(init?.method, 'PUT')
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('x-worker-lease'), false)
    assert.equal(headers.get('content-type'), 'video/mp2t')
    const body = await outputBody(init)
    putBodies.set(key, body)
    putStarted.push(key)
    activePuts += 1
    maxActivePuts = Math.max(maxActivePuts, activePuts)
    try {
      if (key === heldKey) await waitFor(gates.get(key)!.promise, init?.signal)
      else if (releaseNew) {
        // Fall through to acknowledge the transfer without another gate.
      } else {
        let gate = gates.get(key)
        if (gate === undefined) {
          gate = Promise.withResolvers<void>()
          gates.set(key, gate)
        }
        await waitFor(gate.promise, init?.signal)
      }
      return new Response(null, { status: 200 })
    } finally {
      activePuts -= 1
    }
  })
  const client = new ProcessingWorkerClient(url, credential)
  const uploadA = client.uploadOutputs({ job: addJob('job-a'), outputs: outputsA, signal: new AbortController().signal })
  const uploadB = client.uploadOutputs({ job: addJob('job-b'), outputs: outputsB, signal: new AbortController().signal })
  await eventually(() => putStarted.length === 2)
  assert.equal(maxActivePuts, 2)
  // No signed URLs are issued to outputs waiting for transfer capacity.
  assert.equal(signs.length, 2)
  assert.equal(acks.length, 0)
  heldKey = putStarted[0]
  for (const [key, gate] of gates) {
    if (key !== heldKey) gate.resolve()
  }
  releaseNew = true
  await eventually(() => acks.some(item => `${item.jobId}/${item.name}` !== heldKey))
  gates.get(heldKey!)!.resolve()
  await Promise.all([uploadA, uploadB])
  assert.equal(maxActivePuts, 2)
  assert.equal(controlMax.get('job-a'), 1)
  assert.equal(controlMax.get('job-b'), 1)
  assert.equal(signs.length, 6)
  assert.equal(acks.length, 6)
  assert.deepEqual(new Set(acks.map(item => `${item.jobId}/${item.name}`)), new Set(expected.keys()))
  for (const [key, data] of expected) assert.deepEqual(putBodies.get(key), data)
  assert.deepEqual(errors, [])
})

test('video output publishing preserves exact readback and waits for every acknowledgement', async () => {
  const directory = await temporary()
  const outputs = await createOutputs(directory, ['slow.ts', 'seg1.ts', 'seg2.ts'])
  const expected = new Map(outputs.map(item => [item.name, item] as const))
  const ackBodies = new Map<string, Array<Record<string, unknown>>>()
  let finalAcks = 0
  let readbackRequested = false
  const { url, errors } = await fixture(async (req, res, path, raw) => {
    const { jobId, name } = outputPath(path)
    assertOldServerHeaders(req, jobId)
    const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    const item = expected.get(name)
    assert.ok(item)
    assert.equal(body.bytes, item.data.length)
    assert.equal(body.digest, item.digest)
    if (body.action === 'sign') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        url: `https://storage.invalid/${name}?X-Amz-Signature=fixture`,
        headers: { 'Content-Type': 'video/mp2t' },
      }))
      return
    }
    const history = ackBodies.get(name) ?? []
    history.push(body)
    ackBodies.set(name, history)
    if (name === 'seg1.ts' && body.verifiedEtag === undefined) {
      const ticket = JSON.stringify({
        url: 'https://storage.invalid/readback/seg1.ts?X-Amz-Signature=fixture&X-Amz-SignedHeaders=if-match',
        etag: '"generation-seg1"',
      })
      res.writeHead(202, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(ticket)),
      }).end(ticket)
      return
    }
    if (name === 'seg1.ts') {
      assert.equal(body.verifiedEtag, '"generation-seg1"')
      assert.equal('verifiedLastModified' in body, false)
    } else {
      assert.equal(body.verifiedEtag, undefined)
    }
    finalAcks += 1
    res.writeHead(204).end()
  })
  const slowGate = Promise.withResolvers<void>()
  const putBodies = new Map<string, Buffer>()
  let slowPutStarted = false
  mockStorage(async (storageUrl, init) => {
    if (storageUrl.pathname.startsWith('/readback/')) {
      const name = storageUrl.pathname.split('/').at(-1)!
      const item = expected.get(name)
      assert.ok(item)
      assert.ok(init)
      const headers = new Headers(init.headers)
      assert.equal(headers.get('if-match'), '"generation-seg1"')
      assert.equal(headers.get('accept-encoding'), 'identity')
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'error')
      readbackRequested = true
      return new Response(new Uint8Array(item.data), {
        status: 200,
        headers: { etag: '"generation-seg1"', 'content-length': String(item.data.length) },
      })
    }
    const name = storageUrl.pathname.slice(1)
    putBodies.set(name, await outputBody(init))
    if (name === 'slow.ts') {
      slowPutStarted = true
      await waitFor(slowGate.promise, init?.signal)
    }
    return new Response(null, { status: 200 })
  })
  const client = new ProcessingWorkerClient(url, credential)
  let settled = false
  const upload = client.uploadOutputs({
    job: addJob('job-readback'),
    outputs,
    signal: new AbortController().signal,
  }).then(
    () => {
      settled = true
    },
    (error: unknown) => {
      settled = true
      throw error
    },
  )
  await eventually(() => slowPutStarted && finalAcks >= 1)
  assert.equal(finalAcks < outputs.length, true)
  assert.equal(settled, false)
  slowGate.resolve()
  await upload
  assert.equal(settled, true)
  assert.equal(finalAcks, outputs.length)
  assert.equal(readbackRequested, true)
  assert.deepEqual(ackBodies.get('seg1.ts')?.length, 2)
  for (const item of outputs) assert.deepEqual(putBodies.get(item.name), item.data)
  assert.deepEqual(errors, [])
})

test('video output failure cancels and drains started transfers without queuing or publishing more', async () => {
  const directory = await temporary()
  const outputs = await createOutputs(directory, ['a.ts', 'b.ts', 'c.ts', 'd.ts'])
  const signs: string[] = []
  const acks: string[] = []
  const { url, errors } = await fixture(async (req, res, path, raw) => {
    const { jobId, name } = outputPath(path)
    assertOldServerHeaders(req, jobId)
    const body = JSON.parse(raw.toString('utf8')) as { action: string }
    if (body.action === 'sign') {
      signs.push(name)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        url: `https://storage.invalid/${encodeURIComponent(jobId)}/${name}?X-Amz-Signature=fixture`,
        headers: { 'Content-Type': 'video/mp2t' },
      }))
      return
    }
    acks.push(name)
    res.writeHead(204).end()
  })
  let mode: 'failure' | 'recovered' = 'failure'
  let pendingStorage = 0
  let bAborted = false
  const bothStarted = Promise.withResolvers<void>()
  const putStarted = new Set<string>()
  const recoveryGate = Promise.withResolvers<void>()
  let recoveryActive = 0
  let recoveryMax = 0
  mockStorage(async (storageUrl, init) => {
    pendingStorage += 1
    try {
      const key = storageUrl.pathname.slice(1)
      const [jobKey = '', name = ''] = key.split('/')
      await outputBody(init)
      if (mode === 'recovered') {
        recoveryActive += 1
        recoveryMax = Math.max(recoveryMax, recoveryActive)
        try {
          await waitFor(recoveryGate.promise, init?.signal)
        } finally {
          recoveryActive -= 1
        }
        return new Response(null, { status: 200 })
      }
      if (jobKey !== 'job-fail') throw new Error(`unexpected output ${key}`)
      putStarted.add(name)
      if (putStarted.size >= 2) bothStarted.resolve()
      if (name === 'a.ts') {
        await bothStarted.promise
        return new Response(null, { status: 403 })
      }
      if (name === 'b.ts') {
        try {
          await waitUntilAbort(init?.signal)
        } catch (error) {
          bAborted = true
          throw error
        }
      }
      throw new Error(`unexpected failure output ${name}`)
    } finally {
      pendingStorage -= 1
    }
  })
  const client = new ProcessingWorkerClient(url, credential)
  const upload = client.uploadOutputs({
    job: addJob('job-fail'),
    outputs,
    signal: new AbortController().signal,
  })
  const error = await upload.then(
    () => null,
    (failure: unknown) => failure,
  )
  assert.ok(error instanceof ProcessingWorkerError)
  assert.equal(error.code, 'OUTPUT_FAILED')
  assert.equal(error.status, 403)
  assert.equal(bAborted, true)
  assert.equal(pendingStorage, 0)
  assert.equal(putStarted.has('c.ts'), false)
  assert.equal(putStarted.has('d.ts'), false)
  assert.equal(signs.includes('c.ts'), false)
  assert.equal(signs.includes('d.ts'), false)
  assert.deepEqual(acks, [])

  mode = 'recovered'
  const recoveryDir = join(directory, 'recovery')
  await mkdir(recoveryDir, { recursive: true })
  const recoveredOutputs = await createOutputs(recoveryDir, ['r0.ts', 'r1.ts'])
  const recovered = client.uploadOutputs({
    job: addJob('job-recovered'),
    outputs: recoveredOutputs,
    signal: new AbortController().signal,
  })
  await eventually(() => recoveryActive === 2)
  assert.equal(recoveryMax, 2)
  recoveryGate.resolve()
  await within(recovered)
  assert.equal(acks.length, 2)
  assert.deepEqual(errors, [])
})

test('video output cancellation drains started work and never acknowledges or starts more output', async () => {
  const directory = await temporary()
  const outputs = await createOutputs(directory, ['x.ts', 'y.ts', 'z.ts'])
  const signs: string[] = []
  const acks: string[] = []
  const { url, errors } = await fixture(async (req, res, path, raw) => {
    const { jobId, name } = outputPath(path)
    assertOldServerHeaders(req, jobId)
    const body = JSON.parse(raw.toString('utf8')) as { action: string }
    if (body.action === 'sign') {
      signs.push(name)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        url: `https://storage.invalid/${name}?X-Amz-Signature=fixture`,
        headers: { 'Content-Type': 'video/mp2t' },
      }))
      return
    }
    acks.push(name)
    res.writeHead(204).end()
  })
  let pendingStorage = 0
  const started = new Set<string>()
  const bothStarted = Promise.withResolvers<void>()
  mockStorage(async (storageUrl, init) => {
    pendingStorage += 1
    try {
      const name = storageUrl.pathname.slice(1)
      await outputBody(init)
      started.add(name)
      if (started.size >= 2) bothStarted.resolve()
      await waitUntilAbort(init?.signal)
      return new Response(null, { status: 200 })
    } finally {
      pendingStorage -= 1
    }
  })
  const client = new ProcessingWorkerClient(url, credential)
  const controller = new AbortController()
  const upload = client.uploadOutputs({
    job: addJob('job-cancel'),
    outputs,
    signal: controller.signal,
  })
  const errorPromise = upload.then(
    () => null,
    (error: unknown) => error,
  )
  await within(bothStarted.promise)
  controller.abort()
  const error = await errorPromise
  assert.ok(error instanceof ProcessingWorkerError)
  assert.equal(error.code, 'LEASE_LOST')
  assert.equal(pendingStorage, 0)
  assert.deepEqual([...started].sort(), ['x.ts', 'y.ts'])
  assert.equal(signs.includes('z.ts'), false)
  assert.deepEqual(acks, [])
  assert.deepEqual(errors, [])
})

function runnerStub(overrides: Partial<ProcessingWorkerClientLike>) {
  const calls = {
    downloads: [] as string[],
    uploaded: [] as string[],
    completed: [] as Array<{ id: string; result: Record<string, unknown> }>,
    failed: [] as string[],
  }
  const client: ProcessingWorkerClientLike = {
    heartbeat: async () => undefined,
    claim: async () => null,
    renew: async () => undefined,
    downloadInput: async ({ job, destination }) => {
      calls.downloads.push(job.id)
      await writeFile(destination, Buffer.from(job.id))
    },
    uploadOutput: async ({ name }) => {
      calls.uploaded.push(name)
    },
    complete: async (job, options) => {
      calls.completed.push({ id: job.id, result: options.result })
    },
    fail: async job => {
      calls.failed.push(job.id)
    },
    ...overrides,
  }
  return { calls, client }
}

test('runner publishes video renditions through the bounded client set and waits for it before completing', async () => {
  const workRoot = await temporary()
  const uploaded = Promise.withResolvers<void>()
  const observed = Promise.withResolvers<{
    names: string[]
    files: string[]
  }>()
  const { calls, client } = runnerStub({
    uploadOutput: async () => {
      throw new Error('single-output upload should not run for video renditions')
    },
    uploadOutputs: async ({ outputs }) => {
      observed.resolve({
        names: outputs.map(item => item.name),
        files: outputs.map(item => item.filePath),
      })
      await uploaded.promise
    },
  })
  const job = addJob('job-runner')
  const execution = processProcessingJob(client, {
    job,
    signal: new AbortController().signal,
    options: {
      workRoot,
      acquireSlot: async () => async () => undefined,
      engines: {
        'video.rendition': async ({ outputDir }) => {
          await writeFile(join(outputDir, 'seg.ts'), Buffer.from('segment'))
          await writeFile(join(outputDir, 'master.m3u8'), Buffer.from('#EXTM3U\n'))
          return { state: 'ready', hls: 'master.m3u8' }
        },
      },
    },
  })
  const seen = await observed.promise
  assert.deepEqual(seen.names, ['master.m3u8', 'seg.ts'])
  assert.equal(seen.files.length, 2)
  assert.equal(calls.completed.length, 0)
  uploaded.resolve()
  await execution
  assert.equal(calls.completed.length, 1)
  assert.deepEqual(calls.completed[0]?.result, { state: 'ready', hls: 'master.m3u8' })
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(await readdir(workRoot), [])
})

test('runner reports upload failures without completing and keeps sequential fallback for old clients and other tasks', async () => {
  const workRoot = await temporary()
  const failure = runnerStub({
    uploadOutputs: async () => {
      throw new ProcessingWorkerError('OUTPUT_FAILED')
    },
  })
  await processProcessingJob(failure.client, {
    job: addJob('job-upload-fail'),
    signal: new AbortController().signal,
    options: {
      workRoot,
      acquireSlot: async () => async () => undefined,
      engines: {
        'video.rendition': async ({ outputDir }) => {
          await writeFile(join(outputDir, 'seg.ts'), Buffer.from('segment'))
          return { state: 'ready', hls: 'seg.ts' }
        },
      },
    },
  })
  assert.deepEqual(failure.calls.failed, ['job-upload-fail'])
  assert.deepEqual(failure.calls.completed, [])
  assert.deepEqual(await readdir(workRoot), [])

  const oldClient = runnerStub({})
  await processProcessingJob(oldClient.client, {
    job: addJob('job-old-client'),
    signal: new AbortController().signal,
    options: {
      workRoot,
      acquireSlot: async () => async () => undefined,
      engines: {
        'video.rendition': async ({ outputDir }) => {
          await writeFile(join(outputDir, 'b.ts'), Buffer.from('second'))
          await writeFile(join(outputDir, 'a.ts'), Buffer.from('first'))
          return { state: 'ready', hls: 'a.ts' }
        },
      },
    },
  })
  assert.deepEqual(oldClient.calls.uploaded, ['a.ts', 'b.ts'])
  assert.equal(oldClient.calls.completed.length, 1)

  const imageClient = runnerStub({
    uploadOutputs: async () => {
      throw new Error('video output pipeline should not run for images')
    },
  })
  await processProcessingJob(imageClient.client, {
    job: {
      id: 'job-image',
      task: 'image.rendition',
      leaseToken: leaseFor('job-image'),
      params: {},
      inputBytes: '4',
    },
    signal: new AbortController().signal,
    options: {
      workRoot,
      acquireSlot: async () => async () => undefined,
      engines: {
        'image.rendition': async ({ outputDir }) => {
          await writeFile(join(outputDir, 'poster.webp'), Buffer.from('image'))
          return { state: 'ready', image: 'poster.webp' }
        },
      },
    },
  })
  assert.deepEqual(imageClient.calls.uploaded, ['poster.webp'])
  assert.equal(imageClient.calls.completed.length, 1)
  assert.deepEqual(await readdir(workRoot), [])
})
