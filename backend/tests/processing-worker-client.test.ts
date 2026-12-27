import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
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

test('processing claims accept only optional integer priorities in range', () => {
  assert.equal('priority' in parseProcessingJob(job()), false)
  for (const priority of [0, 1, 2, 3, 4]) {
    assert.equal(parseProcessingJob({ ...job(), priority }).priority, priority)
  }
  for (const priority of [-1, 5, 1.5, null, '3', undefined]) {
    assert.throws(() => parseProcessingJob({ ...job(), priority }), ProcessingWorkerError)
  }
})

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function fixture(
  t: TestContext,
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
  t.after(async () => {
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

async function temporary(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-processing-client-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('range input requires exact partial response and bounded bytes', async t => {
  let mode = 'valid'
  const { url, errors } = await fixture(t, (req, res) => {
    assert.equal(req.headers.range, 'bytes=2-4')
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.equal(req.headers['accept-encoding'], 'identity')
    res.statusCode = mode === 'full' ? 200 : 206
    res.setHeader('Content-Range', mode === 'wrong' ? 'bytes 2-4/9' : 'bytes 2-4/10')
    res.end(mode === 'short' ? 'ab' : 'abc')
  })
  const client = new ProcessingWorkerClient(url, credential)
  const options = { start: 2, end: 4, total: 10, signal: new AbortController().signal }
  assert.equal((await client.readRange(job(), options)).toString(), 'abc')
  for (mode of ['full', 'wrong', 'short']) {
    await assert.rejects(client.readRange(job(), options), ProcessingWorkerError)
  }
  await assert.rejects(client.readRange(job(), { ...options, end: 10 }), ProcessingWorkerError)
  assert.deepEqual(errors, [])
})

test('processing worker configuration parses CSV tasks, bounds concurrency and reads token files', async t => {
  const directory = await temporary(t)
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

test('processing client uses bearer auth, lease headers and exact protocol payloads', async t => {
  const directory = await temporary(t)
  const input = Buffer.from('0123456789abcdef')
  const output = Buffer.from('remote-rendition-output')
  const inputPath = join(directory, 'input')
  const outputPath = join(directory, 'image.webp')
  await writeFile(outputPath, output)
  const seen: Array<{
    method?: string
    path: string
    auth?: string
    lease?: string
    length?: string
    body?: string
  }> = []
  const fixtureServer = await fixture(t, async (req, res) => {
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
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(input.length),
      }).end(input)
    } else if (path === '/jobs/job-1/output/image.webp') {
      assert.deepEqual(raw, output)
      assert.equal(req.headers['content-length'], String(output.length))
      assert.equal(req.headers['content-type'], 'application/octet-stream')
      assert.equal(req.headers['accept-encoding'], 'identity')
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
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
  await client.uploadOutput({ job: activeJob, name: 'image.webp', filePath: outputPath, signal })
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
      ['PUT', '/jobs/job-1/output/image.webp', `Bearer ${credential}`, lease],
      ['POST', '/jobs/job-1/complete', `Bearer ${credential}`, lease],
      ['POST', '/jobs/job-1/fail', `Bearer ${credential}`, lease],
    ],
  )
})

test('processing client rejects unsafe URLs, redirects and malformed claims', async t => {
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

  const target = await fixture(t, (_req, res) => {
    res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end()
  })
  const redirecting = new ProcessingWorkerClient(target.url, credential)
  await assert.rejects(
    redirecting.heartbeat(['image.rendition'], new AbortController().signal),
    { code: 'INPUT_UNAVAILABLE' },
  )

  let reply: unknown = { job: null }
  const malformed = await fixture(t, (_req, res) => {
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

test('processing client streams exact input bytes and removes partial files on failure', async t => {
  const directory = await temporary(t)
  const data = Buffer.from('0123456789abcdef')
  let mode: 'ok' | 'short' | 'long' | 'revoked' | 'encoded' | 'wrong-length' = 'ok'
  const fixtureServer = await fixture(t, (req, res) => {
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.equal(req.headers['accept-encoding'], 'identity')
    if (mode === 'revoked') {
      res.writeHead(403).end()
      return
    }
    if (mode === 'encoded') {
      res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(data)
      return
    }
    if (mode === 'wrong-length') {
      res.writeHead(200, { 'Content-Length': String(data.length - 1) }).end(data)
      return
    }
    if (mode === 'short') {
      res.writeHead(200, { 'Content-Length': String(data.length + 2) }).end(data)
      return
    }
    if (mode === 'long') {
      res.writeHead(200, { 'Content-Length': String(data.length - 1) }).end(data)
      return
    }
    res.writeHead(200, { 'Content-Length': String(data.length) }).end(data)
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
        job: job({ inputBytes: String(data.length + 1) }),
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
