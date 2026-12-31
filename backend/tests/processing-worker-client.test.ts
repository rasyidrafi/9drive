import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ProcessingWorkerClient,
  ProcessingWorkerError,
  type ProcessingJob,
} from '../src/modules/processing-worker/client.js'
import { loadConfiguration } from '../src/scripts/processing-worker.js'
import { parseProcessingJob } from '../src/modules/processing-worker/protocol.js'

const credential = 'processing-credential-for-test-only'
const lease = 'lease-token-for-test-only'

function job(overrides: Partial<ProcessingJob> = {}): ProcessingJob {
  return {
    id: 'job-1',
    task: 'image.rendition',
    leaseToken: lease,
    params: { quality: 80 },
    inputBytes: '16',
    ...overrides,
  }
}

test('only grouping claims may exceed the normal JSON control bound', async () => {
  const { readClaimJson, readJson } = await import('../src/modules/processing-worker/http.js')
  const large = 'x'.repeat(70_000)
  const claim = (task: ProcessingJob['task']) => Response.json({ job: job({ task, params: { request: large } }) })
  const parsed = await readClaimJson(claim('people.grouping'), 'INPUT_UNAVAILABLE') as { job: ProcessingJob }
  assert.equal(parsed.job.params.request, large)
  await assert.rejects(readClaimJson(claim('image.rendition'), 'INPUT_UNAVAILABLE'))
  await assert.rejects(readJson(claim('people.grouping'), 'INPUT_UNAVAILABLE'))
})

test('processing claims accept only optional integer priorities in range', () => {
  assert.equal('priority' in parseProcessingJob(job()), false)
  for (const priority of [0, 1, 2, 3, 4]) {
    assert.equal(parseProcessingJob({ ...job(), priority }).priority, priority)
  }
  for (const priority of [-1, 5, 1.5, null, '3', undefined]) {
    assert.throws(() => parseProcessingJob({ ...job(), priority }), ProcessingWorkerError)
  }
})

test('output signs, streams to storage without worker credentials, and acknowledges', async () => {
  const { spyOnFetch } = await import('./fetch-spy.js')
  const directory = await temporary()
  const path = join(directory, 'output')
  const data = Buffer.from('output fixture')
  await writeFile(path, data)
  const digest = createHash('sha256').update(data).digest('hex')
  const calls: string[] = []
  let mode = 'ok'
  const mock = spyOnFetch(async (url, init) => {
    const headers = new Headers(init?.headers)
    assert.equal(init?.redirect, 'error')
    if (new URL(String(url)).hostname === 'storage.invalid') {
      calls.push('put')
      assert.equal(init?.method, 'PUT')
      assert.equal(headers.has('authorization'), false)
      assert.equal(headers.has('x-worker-lease'), false)
      assert.equal(headers.get('content-type'), 'image/webp')
      assert.deepEqual(Buffer.from(await new Response(init?.body).arrayBuffer()), data)
      return new Response(null, { status: mode === 'put-failure' ? 403 : 200 })
    }
    assert.equal(headers.get('authorization'), `Bearer ${credential}`)
    assert.equal(headers.get('x-worker-lease'), lease)
    assert.equal(init?.method, 'POST')
    const payload = JSON.parse(String(init?.body)) as { action: string; bytes: number; digest: string }
    assert.deepEqual(payload, { action: payload.action, bytes: data.length, digest })
    calls.push(payload.action)
    if (payload.action === 'ack') return new Response(null, { status: mode === 'ack-failure' ? 500 : 204 })
    return Response.json({ url: mode === 'bad-url' ? 'http://storage.invalid/object' : 'https://storage.invalid/object?signature=secret', headers: { 'Content-Type': 'image/webp' } })
  })
  onTestFinished(() => mock.mockRestore())
  const client = new ProcessingWorkerClient('https://api.invalid', credential)
  const upload = () => client.uploadOutput({ job: job(), name: 'image.webp', filePath: path, signal: new AbortController().signal })
  await upload()
  assert.deepEqual(calls.splice(0), ['sign', 'put', 'ack'])
  for (mode of ['bad-url', 'put-failure', 'ack-failure']) {
    await assert.rejects(upload(), { code: 'OUTPUT_FAILED' })
    assert.deepEqual(calls.splice(0), mode === 'bad-url' ? ['sign'] : mode === 'put-failure' ? ['sign', 'put'] : ['sign', 'put', 'ack'])
  }
})

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function fixture(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; errors: unknown[] }> {
  const errors: unknown[] = []
  const instance: Server = createServer((req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((error: unknown) => {
        errors.push(error)
        if (!res.headersSent) res.statusCode = 500
        res.end()
      })
  })
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  const address = instance.address()
  assert.ok(address && typeof address !== 'string')
  onTestFinished(async () => {
    instance.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      instance.close(error => (error ? reject(error) : resolve()))
    })
  })
  return {
    url: `http://127.0.0.1:${address.port}/worker/v2/processing`,
    errors,
  }
}

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-processing-client-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function sendTicket(res: ServerResponse) {
  res.writeHead(200, { 'X-9Drive-Input': 's3', 'Content-Type': 'application/json' })
    .end(JSON.stringify({ url: 'https://storage.invalid/input?X-Amz-Signature=fixture', etag: '"fixture"' }))
}

async function storageFixture(reply: () => Response) {
  const { spyOnFetch } = await import('./fetch-spy.js')
  const original = globalThis.fetch
  const fetchSpy = spyOnFetch(async (url, init) => {
    if (new URL(String(url)).hostname !== 'storage.invalid') return original(url, init)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('if-match'), '"fixture"')
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('x-worker-lease'), false)
    const result = reply()
    result.headers.set('etag', '"fixture"')
    return result
  })
  onTestFinished(() => fetchSpy.mockRestore())
}

test('range input requires exact partial response and bounded bytes', async () => {
  let mode = 'valid'
  const { url, errors } = await fixture((req, res) => {
    assert.equal(req.headers.range, 'bytes=2-4')
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.equal(req.headers['accept-encoding'], 'identity')
    sendTicket(res)
  })
  await storageFixture(() => new Response(mode === 'short' ? 'ab' : 'abc', {
    status: mode === 'full' ? 200 : 206,
    headers: mode === 'full' ? {} : { 'Content-Range': mode === 'wrong' ? 'bytes 2-4/9' : 'bytes 2-4/10' },
  }))
  const client = new ProcessingWorkerClient(url, credential)
  const options = { start: 2, end: 4, total: 10, signal: new AbortController().signal }
  assert.equal((await client.readRange(job(), options)).toString(), 'abc')
  for (mode of ['full', 'wrong', 'short']) {
    await assert.rejects(client.readRange(job(), options), ProcessingWorkerError)
  }
  await assert.rejects(client.readRange(job(), { ...options, end: 10 }), ProcessingWorkerError)
  assert.deepEqual(errors, [])
})

test('processing worker configuration parses CSV tasks, bounds concurrency and reads token files', async () => {
  const directory = await temporary()
  const tokenFile = join(directory, 'token')
  await writeFile(tokenFile, 'file-token\n', { mode: 0o600 })

  assert.deepEqual(
    await loadConfiguration({
      WORKER_TOKEN_FILE: tokenFile,
      WORKER_TASKS: 'image.rendition, video.frame',
    } as NodeJS.ProcessEnv),
    {
      apiUrl: 'http://backend:4000/worker/v2/processing',
      token: 'file-token',
      tasks: ['image.rendition', 'video.frame'],
      concurrency: 1,
    },
  )
  assert.deepEqual(
    await loadConfiguration({
      WORKER_URL: 'http://127.0.0.1:1234/worker/v2/processing',
      WORKER_TOKEN: 'direct',
      WORKER_TASKS: 'ai.preview,people.grouping,people.thumbnail',
      WORKER_CONCURRENCY: '8',
    } as NodeJS.ProcessEnv),
    {
      apiUrl: 'http://127.0.0.1:1234/worker/v2/processing',
      token: 'direct',
      tasks: ['ai.preview', 'people.grouping', 'people.thumbnail'],
      concurrency: 8,
    },
  )
  for (const value of ['0', '9', '1.5', '-2', 'abc']) {
    await assert.rejects(
      loadConfiguration({
        WORKER_TOKEN: 'token',
        WORKER_TASKS: 'image.rendition',
        WORKER_CONCURRENCY: value,
      } as NodeJS.ProcessEnv),
      /concurrency/i,
    )
  }
  for (const value of ['', ' ', 'image.rendition,', 'image.rendition,image.rendition', 'unknown.task']) {
    await assert.rejects(
      loadConfiguration({
        WORKER_TOKEN: 'token',
        WORKER_TASKS: value,
      } as NodeJS.ProcessEnv),
      /task/i,
    )
  }
  await assert.rejects(
    loadConfiguration({
      WORKER_TOKEN: 'token',
    } as NodeJS.ProcessEnv),
    /task/i,
  )
  await assert.rejects(loadConfiguration({} as NodeJS.ProcessEnv), /credential/i)
  const empty = join(directory, 'empty')
  await writeFile(empty, ' \n')
  await assert.rejects(
    loadConfiguration({
      WORKER_TOKEN_FILE: empty,
      WORKER_TASKS: 'image.rendition',
    } as NodeJS.ProcessEnv),
    /credential/i,
  )
})

test('processing client uses bearer auth, lease headers and exact protocol payloads', async () => {
  const directory = await temporary()
  const input = Buffer.from('0123456789abcdef')
  await storageFixture(() => new Response(input, { headers: { 'Content-Length': String(input.length) } }))
  const inputPath = join(directory, 'input')
  const seen: Array<{
    method?: string
    path: string
    auth?: string
    lease?: string
    length?: string
    body?: string
  }> = []
  const fixtureServer = await fixture(async (req, res) => {
    const path = (req.url ?? '').replace('/worker/v2/processing', '')
    const raw = await body(req)
    assert.equal(req.headers.authorization, `Bearer ${credential}`)
    if (path !== '/heartbeat' && path !== '/claim') {
      assert.equal(req.headers['x-worker-lease'], lease)
    }
    seen.push({
      method: req.method,
      path,
      auth: req.headers.authorization,
      lease: req.headers['x-worker-lease'] as string | undefined,
      length: req.headers['content-length'] as string | undefined,
      body: raw.length > 0 && path !== '/jobs/job-1/output/image.webp' ? raw.toString('utf8') : undefined,
    })
    if (path === '/heartbeat') {
      assert.deepEqual(JSON.parse(raw.toString('utf8')), {
        protocolVersion: 2,
        capabilities: {
          tasks: ['image.rendition', 'video.frame'],
          concurrency: 2,
          resources: { cpuPercent: 12, activeJobs: 1, hostId: 'host-a' },
          capabilities: { tasks: [{ task: 'image.rendition', concurrency: 2 }] },
        },
      })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else if (path === '/claim') {
      assert.deepEqual(JSON.parse(raw.toString('utf8')), {})
      res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ job: job() }))
    } else if (path === '/jobs/job-1/renew') {
      assert.deepEqual(JSON.parse(raw.toString('utf8')), { progressPercent: 50, etaSeconds: 30 })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else if (path === '/jobs/job-1/input') {
      sendTicket(res)
    } else if (path === '/jobs/job-1/complete') {
      assert.deepEqual(JSON.parse(raw.toString('utf8')), { result: { state: 'ready', image: 'image.webp' } })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else if (path === '/jobs/job-1/fail') {
      assert.deepEqual(JSON.parse(raw.toString('utf8')), {})
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else {
      throw new Error(`unexpected ${req.method} ${path}`)
    }
  })
  const client = new ProcessingWorkerClient(fixtureServer.url, credential)
  const signal = new AbortController().signal
  await client.heartbeat(['image.rendition', 'video.frame'], {
    signal,
    concurrency: 2,
    resources: { cpuPercent: 12, activeJobs: 1, hostId: 'host-a' },
    capabilities: { tasks: [{ task: 'image.rendition', concurrency: 2 }] },
  })
  assert.deepEqual(await client.claim(signal), job())
  const activeJob = job()
  await client.renew(activeJob, { signal, progressPercent: 50, etaSeconds: 30 })
  await client.downloadInput({ job: activeJob, destination: inputPath, signal })
  assert.deepEqual(await readFile(inputPath), input)
  await client.complete(activeJob, { result: { state: 'ready', image: 'image.webp' }, signal })
  await client.fail(activeJob, signal)
  assert.deepEqual(fixtureServer.errors, [])
  assert.deepEqual(
    seen.map(item => [item.method, item.path, item.auth, item.lease]),
    [
      ['POST', '/heartbeat', `Bearer ${credential}`, undefined],
      ['POST', '/claim', `Bearer ${credential}`, undefined],
      ['POST', '/jobs/job-1/renew', `Bearer ${credential}`, lease],
      ['GET', '/jobs/job-1/input', `Bearer ${credential}`, lease],
      ['POST', '/jobs/job-1/complete', `Bearer ${credential}`, lease],
      ['POST', '/jobs/job-1/fail', `Bearer ${credential}`, lease],
    ],
  )
})

test('processing client rejects unsafe URLs, redirects and malformed claims', async () => {
  assert.throws(
    () => new ProcessingWorkerClient('not a url', credential),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('http://user:pass@localhost/', credential),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('http://localhost/?token=x', credential),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('ftp://localhost/', credential),
    /Invalid processing worker configuration/,
  )
  assert.throws(
    () => new ProcessingWorkerClient('http://localhost/', 'bad\ntoken'),
    /Invalid processing worker configuration/,
  )

  const target = await fixture((_req, res) => {
    res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end()
  })
  const redirecting = new ProcessingWorkerClient(target.url, credential)
  await assert.rejects(
    redirecting.heartbeat(['image.rendition'], new AbortController().signal),
    { code: 'INPUT_UNAVAILABLE' },
  )

  let reply: unknown = { job: null }
  const malformed = await fixture((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  })
  const client = new ProcessingWorkerClient(malformed.url, credential)
  const signal = new AbortController().signal
  assert.equal(await client.claim(signal), null)
  for (const bad of [
    {},
    { job: { ...job(), id: 'bad id' } },
    { job: { ...job(), task: 'image.thumbnail' } },
    { job: { ...job(), inputBytes: '0' } },
    { job: { ...job(), inputBytes: 'abc' } },
    { job: { ...job(), leaseToken: '' } },
    { job: { ...job(), leaseToken: 'bad\nlease' } },
    { job: { ...job(), params: [] } },
    { job: 'nope' },
  ]) {
    reply = bad
    await assert.rejects(
      client.claim(signal),
      (error: unknown) => error instanceof ProcessingWorkerError && error.code === 'INVALID_JOB',
    )
  }
  assert.deepEqual(malformed.errors, [])
})

test('processing client streams exact input bytes and removes partial files on failure', async () => {
  const directory = await temporary()
  const data = Buffer.from('0123456789abcdef')
  let mode: 'ok' | 'short' | 'long' | 'revoked' | 'encoded' | 'wrong-length' = 'ok'
  const fixtureServer = await fixture((req, res) => {
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.equal(req.headers['accept-encoding'], 'identity')
    if (mode === 'revoked') {
      res.writeHead(403).end()
      return
    }
    sendTicket(res)
  })
  await storageFixture(() => {
    const headers = new Headers({ 'Content-Length': String(mode === 'wrong-length' ? data.length - 1 : data.length) })
    if (mode === 'encoded') headers.set('Content-Encoding', 'gzip')
    const body = mode === 'short' ? data.subarray(1) : mode === 'long' ? Buffer.concat([data, data]) : data
    return new Response(body, { headers })
  })
  const client = new ProcessingWorkerClient(fixtureServer.url, credential)
  const signal = new AbortController().signal
  const target = join(directory, 'input')
  await client.downloadInput({
    job: job({ inputBytes: String(data.length) }),
    destination: target,
    signal,
  })
  assert.deepEqual(await readFile(target), data)

  for (const next of ['short', 'long', 'revoked', 'encoded', 'wrong-length'] as const) {
    mode = next
    const partial = join(directory, `partial-${next}`)
    await assert.rejects(
      client.downloadInput({
        job: job({ inputBytes: String(data.length) }),
        destination: partial,
        signal,
      }),
      { code: next === 'revoked' ? 'LEASE_LOST' : 'INPUT_UNAVAILABLE' },
      next,
    )
    await assert.rejects(stat(partial), { code: 'ENOENT' })
  }
  await assert.rejects(
    client.downloadInput({
      job: job({ inputBytes: String(data.length) }),
      destination: target,
      signal,
    }),
    { code: 'INPUT_UNAVAILABLE' },
  )
  assert.deepEqual(await readFile(target), data)
  assert.deepEqual(fixtureServer.errors, [])
})

test('S3 full inputs and AI preview ranges use only signed storage headers and reject truncated downloads', async () => {
  const { spyOnFetch } = await import('./fetch-spy.js')
  const root = await mkdtemp(join(tmpdir(), '9drive-signed-input-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const worker = new ProcessingWorkerClient('https://api.invalid/worker/v2/processing', credential)
  const signal = new AbortController().signal
  const api: string[] = []
  const storage: string[] = []
  let truncate = false
  const mock = spyOnFetch(async (url, init) => {
    const headers = new Headers(init?.headers)
    const range = headers.get('range')
    if (new URL(String(url)).hostname === 'api.invalid') {
      assert.equal(headers.get('x-worker-lease'), lease)
      api.push(headers.get('x-9drive-input') ?? 'relay')
      if (headers.has('x-9drive-input')) return Response.json({ url: 'https://s3.invalid/object?X-Amz-Signature=fixture', etag: '"version"' }, { headers: { 'X-9Drive-Input': 's3' } })
      return new Response('relay', { headers: { 'Content-Length': '5' } })
    }
    storage.push(range ?? 'full')
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('x-worker-lease'), false)
    assert.equal(headers.get('if-match'), '"version"')
    if (range) return new Response('bc', { status: 200, headers: { etag: '"version"', 'Content-Range': 'bytes 1-2/5', 'Content-Length': '2' } })
    return new Response(truncate ? 'a' : 'abcde', { headers: { etag: '"version"', 'Content-Length': '5' } })
  })
  onTestFinished(() => mock.mockRestore())
  const input = job({ inputBytes: '5', task: 'video.rendition' })
  for (truncate of [false, true]) {
    const destination = join(root, String(truncate))
    const download = worker.downloadInput({ job: input, destination, signal })
    if (truncate) {
      await assert.rejects(download)
      await assert.rejects(stat(destination), { code: 'ENOENT' })
    } else {
      await download
      assert.equal(await readFile(destination, 'utf8'), 'abcde')
    }
  }
  const bytes = await worker.readRange(job({ task: 'ai.preview', inputBytes: '5' }), { start: 1, end: 2, total: 5, signal })
  assert.equal(bytes.toString(), 'bc')
  // A truncated transfer gets up to three attempts with a fresh ticket each time; ranges remain direct.
  assert.deepEqual(api, ['s3', 's3', 's3', 's3', 's3'])
  assert.deepEqual(storage, ['full', 'full', 'full', 'full', 'bytes=1-2'])
})
