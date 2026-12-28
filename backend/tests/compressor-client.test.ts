import { spyOnFetch } from './fetch-spy.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CompressionWorkerClient,
  CompressionWorkerError,
  outputMimeForTask,
  type CompressionJob,
  type CompressionOutputDeclaration,
} from '../src/modules/compressor/client.js'

const credential = 'compression-credential-for-test-only'
const lease = 'lease-token-for-test-only'

function job(overrides: Partial<CompressionJob> = {}): CompressionJob {
  return {
    id: 'job-1',
    task: 'image.compress',
    mimeType: 'image/png',
    sizeBytes: '1000',
    leaseToken: lease,
    ...overrides,
  }
}

function declaration(data: Buffer): CompressionOutputDeclaration {
  return {
    sizeBytes: String(data.length),
    mimeType: 'image/webp',
    sha256: createHash('sha256').update(data).digest('hex'),
  }
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

async function server(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const errors: unknown[] = []
  const instance = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(error => {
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
    await new Promise<void>(resolve => instance.close(() => resolve()))
  })
  return { errors, instance, url: `http://127.0.0.1:${address.port}/worker/v2/compression` }
}

async function temporary(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-compressor-client-test-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('configuration rejects unsafe URLs, credentials and missing tasks', () => {
  assert.throws(() => new CompressionWorkerClient('not a url', credential), /Invalid compression worker configuration/)
  assert.throws(() => new CompressionWorkerClient('http://user:pass@localhost/', credential), /Invalid compression worker configuration/)
  assert.throws(() => new CompressionWorkerClient('http://localhost/?token=x', credential), /Invalid compression worker configuration/)
  assert.throws(() => new CompressionWorkerClient('ftp://localhost/', credential), /Invalid compression worker configuration/)
  assert.throws(() => new CompressionWorkerClient('http://localhost/', 'bad\ntoken'), /Invalid compression worker configuration/)
  assert.equal(outputMimeForTask('image.compress'), 'image/webp')
  assert.equal(outputMimeForTask('video.compress'), 'video/mp4')
})

test('heartbeat, claim, renew, skip and fail use bearer auth, lease header and exact JSON payloads', async () => {
  const seen: Array<{ method?: string; path: string; auth?: string; lease?: string; body: unknown }> = []
  let claims = 0
  const fixture = await server(async (req, res) => {
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    const raw = await body(req)
    const parsed = raw.length ? JSON.parse(raw.toString('utf8')) : undefined
    seen.push({ method: req.method, path, auth: req.headers.authorization, lease: req.headers['x-worker-lease'] as string | undefined, body: parsed })
    if (req.headers.authorization !== `Bearer ${credential}`) {
      res.writeHead(401).end()
      return
    }
    if (path === '/heartbeat') {
      assert.deepEqual(parsed, { protocolVersion: 2, capabilities: { tasks: ['image.compress', 'video.compress'], concurrency: 1 } })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
    } else if (path === '/claim') {
      assert.deepEqual(parsed, {})
      claims++
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        job: claims === 1 ? job() : null,
      }))
    } else {
      assert.equal(req.headers['x-worker-lease'], lease)
      if (path === '/jobs/job-1/renew') {
        assert.deepEqual(parsed, {})
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      } else if (path === '/jobs/job-1/skip') {
        assert.deepEqual(parsed, { reason: 'unsupported' })
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      } else if (path === '/jobs/job-1/fail') {
        assert.deepEqual(parsed, {})
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      } else throw new Error(`unexpected ${path}`)
    }
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const signal = new AbortController().signal
  await client.heartbeat(['image.compress', 'video.compress'], signal)
  assert.deepEqual(await client.claim(signal), job())
  assert.equal(await client.claim(signal), null)
  await client.renew(job(), signal)
  await client.skip({ job: job(), reason: 'unsupported', signal })
  await client.fail(job(), signal)
  assert.deepEqual(fixture.errors, [])
  assert.deepEqual(seen.map(item => [item.method, item.path, item.auth, item.lease]), [
    ['POST', '/heartbeat', `Bearer ${credential}`, undefined],
    ['POST', '/claim', `Bearer ${credential}`, undefined],
    ['POST', '/claim', `Bearer ${credential}`, undefined],
    ['POST', '/jobs/job-1/renew', `Bearer ${credential}`, lease],
    ['POST', '/jobs/job-1/skip', `Bearer ${credential}`, lease],
    ['POST', '/jobs/job-1/fail', `Bearer ${credential}`, lease],
  ])
})

test('heartbeat sends capability and resource metadata without modification', async () => {
  let received: unknown
  const fixture = await server(async (req, res) => {
    received = JSON.parse((await body(req)).toString())
    res.writeHead(200).end('{}')
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const resources = { hostId: 'test-host', activeJobs: 1, memoryBytes: 1024 }
  const capabilities = { mimeTypes: ['image/png'], maxInputBytes: { 'image.compress': '1024' } }
  await client.heartbeat(['image.compress'], { signal: new AbortController().signal, concurrency: 2, resources, capabilities })
  assert.deepEqual(received, { protocolVersion: 2, capabilities: { tasks: ['image.compress'], concurrency: 2, resources, capabilities } })
  assert.deepEqual(fixture.errors, [])
})

test('claim response shapes and invalid inputs are rejected without leaking server details', async () => {
  let reply: unknown = { job: null }
  const fixture = await server((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const signal = new AbortController().signal
  assert.equal(await client.claim(signal), null)
  for (const bad of [
    {},
    { job: { ...job(), id: 'bad id' } },
    { job: { ...job(), task: 'image.thumbnail' } },
    { job: { ...job(), sizeBytes: '0' } },
    { job: { ...job(), sizeBytes: 'abc' } },
    { job: { ...job(), leaseToken: '' } },
    { job: { ...job(), leaseToken: 'bad\nlease' } },
    { job: { ...job(), mimeType: '' } },
    { job: 'nope' },
  ]) {
    reply = bad
    await assert.rejects(client.claim(signal), (error: unknown) =>
      error instanceof CompressionWorkerError && error.code === 'INVALID_JOB')
  }
  reply = { job: job({ sizeBytes: '123' }) }
  assert.deepEqual((await client.claim(signal))?.sizeBytes, '123')
  assert.deepEqual(fixture.errors, [])
})

test('worker never follows redirects with bearer credentials', async () => {
  let redirected = 0
  const target = await server((_req, res) => { redirected++; res.writeHead(200).end('{}') })
  const origin = await server((_req, res) => { res.writeHead(302, { Location: target.url }).end() })
  const client = new CompressionWorkerClient(origin.url, credential)
  await assert.rejects(client.heartbeat(['image.compress'], new AbortController().signal), { code: 'INPUT_UNAVAILABLE' })
  assert.equal(redirected, 0)
  assert.deepEqual(target.errors, [])
})

test('downloadInput streams exact declared bytes and removes partial files on every failure', async () => {
  const directory = await temporary()
  const data = Buffer.from('0123456789abcdef')
  let mode: 'ok' | 'short' | 'long' | 'revoked' | 'encoded' | 'wrong-length' = 'ok'
  const fixture = await server((req, res) => {
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.equal(req.headers['accept-encoding'], 'identity')
    if (mode === 'revoked') { res.writeHead(403).end(); return }
    if (mode === 'encoded') { res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(data); return }
    if (mode === 'wrong-length') { res.writeHead(200, { 'Content-Length': String(data.length - 1) }).end(data); return }
    if (mode === 'short') { res.writeHead(200, { 'Content-Length': String(data.length + 2) }).end(data); return }
    if (mode === 'long') { res.writeHead(200, { 'Content-Length': String(data.length - 1) }).end(data); return }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(data.length) }).end(data)
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const signal = new AbortController().signal
  const target = join(directory, 'input')
  await client.downloadInput({ job: job({ sizeBytes: String(data.length) }), destination: target, signal })
  assert.deepEqual(await readFile(target), data)

  for (const next of ['short', 'long', 'revoked', 'encoded', 'wrong-length'] as const) {
    mode = next
    const partial = join(directory, `partial-${next}`)
    const expected = next === 'revoked' ? 'LEASE_LOST' : next === 'long' || next === 'encoded' || next === 'wrong-length' ? 'INPUT_UNAVAILABLE' : 'INPUT_UNAVAILABLE'
    await assert.rejects(client.downloadInput({ job: job({ sizeBytes: String(data.length + 1) }), destination: partial, signal }), { code: expected }, next)
    await assert.rejects(stat(partial), { code: 'ENOENT' })
  }
  await assert.rejects(client.downloadInput({ job: job(), destination: target, signal }), { code: 'INPUT_UNAVAILABLE' })
  assert.deepEqual(await readFile(target), data)
  assert.deepEqual(fixture.errors, [])
})

test('output declaration and offset responses are validated before any transfer', async () => {
  const directory = await temporary()
  const output = Buffer.from('encoded-output-bytes')
  const source = join(directory, 'out')
  await writeFile(source, output)
  let opens = 0
  const puts: Array<{ range?: string; type?: string }> = []
  const fixture = await server(async (req, res) => {
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    if (path === '/jobs/job-1/output' && req.method === 'POST') {
      const value = JSON.parse((await body(req)).toString())
      opens++
      if (opens === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: '0', chunkSize: output.length }))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: '1', chunkSize: output.length }))
      }
      assert.equal(value.mimeType, 'image/webp')
      return
    }
    if (path === '/jobs/job-1/output' && req.method === 'PUT') {
      puts.push({ range: req.headers['content-range'] as string, type: req.headers['content-type'] })
      await body(req)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(output.length) }))
      return
    }
    throw new Error(`unexpected ${req.method} ${path}`)
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const valid = declaration(output)
  const signal = new AbortController().signal
  // Client rejects the 5% rule and malformed declarations without a request.
  await assert.rejects(client.openOutput({ job: job({ sizeBytes: '10' }), declaration: declaration(Buffer.alloc(10)), signal }), { code: 'INVALID_OUTPUT' })
  await assert.rejects(client.openOutput({ job: job(), declaration: { ...valid, mimeType: 'video/mp4' as 'image/webp' }, signal }), { code: 'INVALID_OUTPUT' })
  await assert.rejects(client.openOutput({ job: job(), declaration: { ...valid, sha256: 'A'.repeat(64) }, signal }), { code: 'INVALID_OUTPUT' })
  await assert.rejects(client.openOutput({ job: job(), declaration: { ...valid, sha256: 'abc' }, signal }), { code: 'INVALID_OUTPUT' })
  await assert.rejects(client.openOutput({ job: job(), declaration: { ...valid, sizeBytes: '0' }, signal }), { code: 'INVALID_OUTPUT' })
  assert.equal(opens, 0)

  const session = await client.openOutput({ job: job(), declaration: valid, signal })
  assert.deepEqual(session, { offset: 0, chunkSize: output.length })
  const next = await client.putOutput({ job: job(), chunk: output, start: 0, total: output.length, mimeType: 'image/webp', signal })
  assert.equal(next, output.length)
  // A full upload uses the declared session offset and chunkSize.
  await client.uploadOutput({ job: job(), filePath: source, declaration: valid, signal })
  assert.equal(opens, 2)
  assert.ok(puts.length >= 1)
  assert.equal(puts[0]?.type, 'image/webp')
  assert.match(puts[0]?.range ?? '', /^bytes \d+-\d+\/\d+$/)
  assert.deepEqual(fixture.errors, [])
})

test('uploadOutput resumes from partial offsets, reconciles lost responses and bounds stalls', async () => {
  const directory = await temporary()
  const data = Buffer.from('abcdefghijklmnopqrst') // 20 bytes, chunkSize 8
  const source = join(directory, 'output.mp4')
  await writeFile(source, data)
  const decl: CompressionOutputDeclaration = {
    sizeBytes: String(data.length),
    mimeType: 'video/mp4',
    sha256: createHash('sha256').update(data).digest('hex'),
  }
  const claimed = job({ task: 'video.compress', mimeType: 'video/mp4', sizeBytes: '1000' })
  const received = Buffer.alloc(data.length)
  let offset = 0
  let mode: 'partial' | 'lost-response' | 'stalled' | 'revoked' = 'partial'
  let opens = 0
  let puts = 0
  let bytesSent = 0
  const fixture = await server(async (req, res) => {
    const path = (req.url ?? '').replace('/worker/v2/compression', '')
    assert.equal(req.headers['x-worker-lease'], lease)
    if (req.method === 'POST' && path === '/jobs/job-1/output') {
      opens++
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(offset), chunkSize: 8 }))
      return
    }
    if (req.method === 'PUT' && path === '/jobs/job-1/output') {
      puts++
      if (mode === 'revoked') { res.writeHead(410).end(); return }
      if (mode === 'stalled') { res.writeHead(500).end(); return }
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers['content-range']))
      assert.ok(range, 'valid content-range')
      const start = Number(range[1]), end = Number(range[2]), total = Number(range[3])
      const chunk = await body(req)
      assert.equal(chunk.length, end - start + 1)
      assert.equal(total, data.length)
      assert.equal(start, offset)
      bytesSent += chunk.length
      if (mode === 'partial') {
        const accepted = Math.min(3, chunk.length)
        chunk.copy(received, start, 0, accepted)
        offset = start + accepted
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(offset) }))
      } else if (mode === 'lost-response') {
        chunk.copy(received, start)
        offset = start + chunk.length
        // The server applied the bytes but the response is lost once.
        if (puts === 1) { res.writeHead(503).end(); return }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(offset) }))
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ offset: String(offset) }))
      }
      return
    }
    if (req.method === 'POST' && path === '/jobs/job-1/complete') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
      return
    }
    throw new Error(`unexpected ${req.method} ${path}`)
  })
  const client = new CompressionWorkerClient(fixture.url, credential, { retryDelayMs: 1, maxStalledUploadAttempts: 3 })
  const signal = new AbortController().signal

  mode = 'partial'
  await client.uploadOutput({ job: claimed, filePath: source, declaration: decl, signal })
  assert.deepEqual(received, data)
  assert.equal(offset, data.length)
  // The server advances by 3 bytes per accepted partial request, so the
  // client re-reads from the acknowledged offset and never skips ahead. Each
  // request body is limited to the declared chunk size.
  assert.ok(puts >= 7)
  assert.equal(bytesSent, 8 + 8 + 8 + 8 + 8 + 5 + 2)

  // Reset with a lost response: the client must reconcile via POST /output
  // instead of resending bytes already durably stored.
  offset = 0; puts = 0; bytesSent = 0; opens = 0
  received.fill(0)
  mode = 'lost-response'
  await client.uploadOutput({ job: claimed, filePath: source, declaration: decl, signal })
  assert.deepEqual(received, data)
  assert.equal(offset, data.length)
  assert.equal(bytesSent, 20)
  assert.ok(opens >= 2)

  // No progress at all: bounded and rejects without hanging.
  offset = 0; puts = 0; bytesSent = 0
  received.fill(0)
  mode = 'stalled'
  await assert.rejects(client.uploadOutput({ job: claimed, filePath: source, declaration: decl, signal }), { code: 'OUTPUT_FAILED' })
  assert.equal(puts, 3)

  // A revoked lease stops immediately.
  puts = 0
  mode = 'revoked'
  await assert.rejects(client.uploadOutput({ job: claimed, filePath: source, declaration: decl, signal }), { code: 'LEASE_LOST' })
  assert.equal(puts, 1)
  assert.deepEqual(fixture.errors, [])
})

test('complete reports lease loss separately from transient output failures', async () => {
  let status = 200
  let seen = 0
  const fixture = await server(async (req, res) => {
    assert.equal(req.url, '/worker/v2/compression/jobs/job-1/complete')
    assert.equal(req.method, 'POST')
    assert.equal(req.headers['x-worker-lease'], lease)
    assert.deepEqual(JSON.parse((await body(req)).toString()), {})
    seen++
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(status === 200 ? '{}' : '{}')
  })
  const client = new CompressionWorkerClient(fixture.url, credential)
  const signal = new AbortController().signal
  await client.complete(job(), signal)
  status = 409
  await assert.rejects(client.complete(job(), signal), { code: 'LEASE_LOST', status: 409 })
  status = 500
  await assert.rejects(client.complete(job(), signal), { code: 'OUTPUT_FAILED', status: 500 })
  assert.equal(seen, 3)
  assert.deepEqual(fixture.errors, [])
})

test('direct compression uses isolated storage requests and falls back to relay on unsupported S3', async () => {
  const dir = await temporary()
  const signal = new AbortController().signal
  const client = new CompressionWorkerClient('https://api.invalid/worker/v2/compression', credential)
  const actions: string[] = []
  const storageHeaders: Headers[] = []
  let unsupported = false
  const fetchMock = spyOnFetch(async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.host === 'storage.invalid') {
      storageHeaders.push(headers)
      actions.push(`storage:${init?.method ?? 'GET'}:${init?.redirect}`)
      if (unsupported) return new Response(null, { status: 403 })
      return new Response('data', { headers: { etag: 'version', 'content-length': '4' } })
    }
    assert.equal(headers.get('authorization'), `Bearer ${credential}`)
    if (url.pathname.endsWith('/claim')) return Response.json({ job: job({ directS3: true, sizeBytes: '4' }) })
    assert.equal(headers.get('x-worker-lease'), lease)
    if (url.pathname.endsWith('/direct')) {
      const { action } = JSON.parse(String(init?.body))
      actions.push(action)
      return Response.json(action === 'ack' ? { offset: '2' } : { url: 'https://storage.invalid/key?X-Amz-Signature=fixture', etag: 'version' })
    }
    actions.push(`relay:${init?.method}`)
    if (init?.method === 'GET') return new Response('copy', { headers: { 'content-length': '4' } })
    return Response.json({ offset: '2' })
  })
  onTestFinished(() => fetchMock.mockRestore())
  const claimed = await client.claim(signal)
  assert.ok(claimed?.directS3)
  const part = { job: claimed, chunk: Buffer.from('ok'), start: 0, total: 2, mimeType: 'image/webp' as const, signal }
  for (const mode of ['direct', 'relay']) {
    unsupported = mode === 'relay'
    const destination = join(dir, mode)
    await client.downloadInput({ job: claimed, destination, signal })
    assert.equal((await readFile(destination)).toString(), unsupported ? 'copy' : 'data')
    assert.equal(await client.putOutput(part), 2)
  }
  assert.deepEqual(actions, ['input', 'storage:GET:error', 'part', 'storage:PUT:error', 'ack',
    'input', 'storage:GET:error', 'relay:GET', 'part', 'storage:PUT:error', 'relay:PUT'])
  assert.equal(storageHeaders[0].get('if-match'), 'version')
  for (const headers of storageHeaders) {
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('x-worker-lease'), false)
  }
})
