import { createHash } from 'node:crypto'
import { spyOnFetch } from './fetch-spy.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import { MediaWorkerClient } from '../src/modules/media-renderer/client.js'
import { renderThumbnail } from '../src/modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim } from '../src/modules/media-renderer/types.js'
import { processMediaJob, runMediaWorker } from '../src/scripts/media-worker.js'

const lease = 'lease-for-test-only'
const credential = 'credential-for-test-only'
function job(overrides: Partial<MediaClaim> = {}): MediaClaim {
  return {
    id: 'job-1', task: 'image.thumbnail', lease, mimeType: 'image/png', sizeBytes: '4',
    profileVersion: 1, expiresAt: new Date(Date.now() + 2_000).toISOString(), ...overrides,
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
  return { instance, errors, url: `http://127.0.0.1:${address.port}/worker/v2/media` }
}

async function close(instance: Server) {
  instance.closeAllConnections()
  await new Promise<void>(resolve => instance.close(() => resolve()))
}

test('claim rejects a legacy lease field', async () => {
  const fixture = await server((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ job: job() }))
  })
  onTestFinished(() => close(fixture.instance))
  await assert.rejects(new MediaWorkerClient(fixture.url, credential).claim(new AbortController().signal), { code: 'INVALID_JOB' })
})

async function within<T>(promise: Promise<T>, timeout = 4_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeout)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

type MockClient = Parameters<typeof processMediaJob>[0]

function mockClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    heartbeat: async () => {}, claim: async () => null,
    renew: async () => new Date(Date.now() + 2_000).toISOString(),
    readRange: async () => Buffer.alloc(0), result: async () => {}, fail: async () => {},
    ...overrides,
  }
}

function directTicket(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'X-9Drive-Input': 's3' })
    .end(JSON.stringify({ url: 'https://storage.invalid/source?X-Amz-Signature=test', etag: '"source"' }))
}

function stubStorage(handle: (headers: Headers, init: RequestInit) => Response) {
  const request = globalThis.fetch
  const mock = spyOnFetch(async (target, init = {}) => {
    const url = new URL(String(target))
    if (url.hostname === '127.0.0.1') return await request(target, init)
    assert.equal(url.origin, 'https://storage.invalid')
    const headers = new Headers(init.headers)
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('x-worker-lease'), false)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    return handle(headers, init)
  })
  onTestFinished(() => mock.mockRestore())
}

test('external worker renews its lease and transfers thumbnail bytes only with S3', async () => {
  const image = await sharp({ create: { width: 800, height: 400, channels: 3, background: 'orange' } }).png().toBuffer()
  const claimed = job({ sizeBytes: String(image.length) })
  let heartbeats = 0
  let renewals = 0
  let claims = 0
  let ranges = 0
  let finish!: (output: Buffer) => void
  const completed = new Promise<Buffer>(resolve => { finish = resolve })
  let stored: Buffer | undefined
  stubStorage((headers, init) => {
    if (init.method === 'PUT') {
      assert.equal(headers.get('content-type'), 'image/webp')
      assert.ok(init.body instanceof Uint8Array)
      stored = Buffer.from(init.body)
      return new Response(null, { status: 200 })
    }
    assert.equal(headers.get('if-match'), '"source"')
    assert.equal(headers.get('range'), `bytes=0-${image.length - 1}`)
    ranges++
    return new Response(new Uint8Array(image), { status: 206, headers: {
      etag: '"source"', 'Content-Range': `bytes 0-${image.length - 1}/${image.length}`, 'Content-Length': String(image.length),
    } })
  })
  const fixture = await server(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${credential}`)
    const path = req.url?.replace('/worker/v2/media', '')
    if (path === '/heartbeat') {
      const value = JSON.parse((await body(req)).toString())
      assert.equal(value.protocolVersion, 2)
      assert.equal(value.capabilities.concurrency, 4)
      assert.ok(value.capabilities.formats.includes('image/heic') && value.capabilities.formats.includes('video/webm'))
      heartbeats++
      res.writeHead(204).end()
    } else if (path === '/claim') {
      assert.deepEqual(JSON.parse((await body(req)).toString()), {})
      claims++
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ job: claims === 1 ? { ...claimed, lease: undefined, expiresAt: undefined, leaseToken: claimed.lease, leaseExpiresAt: claimed.expiresAt } : null }))
    } else {
      assert.equal(req.headers['x-worker-lease'], lease)
      if (path === '/jobs/job-1/input') {
        assert.equal(req.headers.range, `bytes=0-${image.length - 1}`)
        assert.equal(req.headers['accept-encoding'], 'identity')
        directTicket(res)
      } else if (path === '/jobs/job-1/renew') {
        assert.deepEqual(JSON.parse((await body(req)).toString()), {})
        renewals++
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ expiresAt: new Date(Date.now() + 2_000).toISOString() }))
      } else if (path === '/jobs/job-1/result') {
        assert.equal(req.method, 'POST')
        assert.equal(req.headers['content-type'], 'application/json')
        assert.equal(req.headers['x-9drive-dimensions'], '800x400')
        const result = JSON.parse((await body(req)).toString())
        if (result.action === 'sign') {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            url: 'https://storage.invalid/thumb?X-Amz-Signature=test', headers: { 'content-type': 'image/webp' },
          }))
          return
        }
        assert.ok(stored)
        assert.deepEqual(result, { action: 'ack', bytes: stored.length, digest: createHash('sha256').update(stored).digest('hex') })
        res.writeHead(204).end()
        finish(stored)
      } else throw new Error('unexpected route')
    }
  })
  onTestFinished(() => close(fixture.instance))
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const worker = runMediaWorker(new MediaWorkerClient(fixture.url, credential), { signal: controller.signal, timing: {
    heartbeatMs: 20, idlePollMs: 10, errorPollMs: 10, renewMaxMs: 20,
    render: async (item, options) => { await sleep(100); return renderThumbnail(item, options) },
  } })
  const output = await within(completed).catch(error => {
    throw new Error(`completion failed: ${String(error)}; heartbeat=${heartbeats}, claims=${claims}, renewals=${renewals}, ranges=${ranges}, fixture=${fixture.errors.map(String)}`)
  })
  await sleep(30)
  controller.abort()
  await within(worker)
  assert.deepEqual(fixture.errors, [])
  assert.ok(heartbeats >= 2)
  assert.ok(renewals >= 1)
  assert.ok(claims >= 2)
  assert.equal(ranges, 1)
  const meta = await sharp(output).metadata()
  assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 384, 192])
})

test('input requires the exact requested range and stops on malformed or oversized responses', async () => {
  let mode = 'valid'
  const fixture = await server((req, res) => {
    assert.equal(req.headers.range, 'bytes=0-3')
    assert.equal(req.headers['x-worker-lease'], lease)
    if (mode === 'revoked') { res.writeHead(403).end(); return }
    directTicket(res)
  })
  stubStorage(headers => {
    assert.equal(headers.get('range'), 'bytes=0-3')
    if (mode === 'ignored') return new Response(new Uint8Array(64 * 1024))
    const result: Record<string, string> = { etag: '"source"', 'Content-Range': mode === 'wrong-range' ? 'bytes 1-3/4' : 'bytes 0-3/4' }
    if (mode === 'wrong-length') result['Content-Length'] = '3'
    if (mode === 'encoded') result['Content-Encoding'] = 'gzip'
    const data = mode === 'short' || mode === 'wrong-length' ? 'abc' : mode === 'overlong' ? 'abcdef' : 'abcd'
    return new Response(data, { status: 206, headers: result })
  })
  onTestFinished(() => close(fixture.instance))
  const client = new MediaWorkerClient(fixture.url, credential)
  const signal = new AbortController().signal
  await assert.rejects(client.readRange(job(), { start: 0, end: 16 * 1024 * 1024, total: 16 * 1024 * 1024 + 1, signal }), { code: 'INPUT_TOO_LARGE' })
  const range = { start: 0, end: 3, total: 4, signal }
  assert.equal((await client.readRange(job(), range)).toString(), 'abcd')
  for (mode of ['ignored', 'wrong-range', 'wrong-length', 'short', 'overlong', 'encoded']) {
    await assert.rejects(client.readRange(job(), range), { code: 'INPUT_UNAVAILABLE' }, mode)
  }
  mode = 'revoked'
  await assert.rejects(client.readRange(job(), range), { code: 'LEASE_LOST' })
  assert.deepEqual(fixture.errors, [])
})

test('revoked lease or shutdown aborts active decoding without result or failure report', async () => {
  for (const action of ['revoked', 'shutdown'] as const) {
    const controller = new AbortController()
    let started!: () => void
    const rendering = new Promise<void>(resolve => { started = resolve })
    let renewals = 0
    let results = 0
    let failures = 0
    let aborted = false
    const client = mockClient({
      renew: async () => { renewals++; throw new MediaWorkerError('LEASE_LOST') },
      result: async () => { results++ }, fail: async () => { failures++ },
    })
    const processing = processMediaJob(client, { job: job(), shutdown: controller.signal, timing: {
      renewMaxMs: action === 'revoked' ? 10 : 1_000,
      render: async (_item, { signal }) => {
        started()
        await new Promise<void>(resolve => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        aborted = signal.aborted
        return Buffer.from('not published')
      },
    } })
    await within(rendering)
    if (action === 'shutdown') controller.abort()
    await within(processing)
    assert.equal(aborted, true)
    assert.equal(results, 0)
    assert.equal(failures, 0)
    if (action === 'revoked') assert.equal(renewals, 1)
  }
})

test('a hanging renewal cannot let work continue past the lease deadline', async () => {
  let results = 0
  let stopped = false
  const client = mockClient({
    renew: async (_item: MediaClaim, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      throw new Error('cancelled')
    },
    result: async () => { results++ },
  })
  await within(processMediaJob(client, { job: job({ expiresAt: new Date(Date.now() + 100).toISOString() }), shutdown: new AbortController().signal, timing: {
    renewMaxMs: 10,
    render: async (_item, { signal }) => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      stopped = true
      return Buffer.alloc(1)
    },
  } }))
  assert.equal(stopped, true)
  assert.equal(results, 0)
})

test('render failure reports only a stable code; an already expired job does nothing', async () => {
  const codes: string[] = []
  let renders = 0
  let results = 0
  const client = mockClient({
    fail: async (_item, { code }) => { codes.push(code) },
    result: async () => { results++ },
  })
  const render = async () => { renders++; throw new Error(`secret ${credential} ${lease}`) }
  await processMediaJob(client, { job: job(), shutdown: new AbortController().signal, timing: { render } })
  assert.deepEqual(codes, ['RENDER_FAILED'])
  await processMediaJob(client, { job: job({ expiresAt: new Date(Date.now() - 1_000).toISOString() }), shutdown: new AbortController().signal, timing: { render } })
  assert.equal(renders, 1)
  assert.equal(results, 0)
  assert.deepEqual(codes, ['RENDER_FAILED'])
})

test('worker retries claim/heartbeat failures and resumes processing', async () => {
  let claims = 0
  let beats = 0
  let finish!: () => void
  const published = new Promise<void>(resolve => { finish = resolve })
  const client = mockClient({
    heartbeat: async () => { beats++; if (beats === 1) throw new Error('temporary') },
    claim: async () => {
      claims++
      if (claims === 1) throw new Error('temporary')
      return claims === 2 ? job() : null
    },
    result: async () => { finish() },
  })
  const controller = new AbortController()
  const worker = runMediaWorker(client, { signal: controller.signal, timing: {
    heartbeatMs: 5, idlePollMs: 5, errorPollMs: 5, render: async () => Buffer.from('rendered'),
  } })
  await within(published)
  await sleep(15)
  controller.abort()
  await within(worker)
  assert.ok(claims >= 2)
  assert.ok(beats >= 2)
})

test('job access rejected by server is not followed by a fail or result', async () => {
  const paths: string[] = []
  const fixture = await server((req, res) => { paths.push(req.url ?? ''); res.writeHead(403).end() })
  onTestFinished(() => close(fixture.instance))
  await processMediaJob(new MediaWorkerClient(fixture.url, credential), { job: job(), shutdown: new AbortController().signal })
  assert.deepEqual(paths, ['/worker/v2/media/jobs/job-1/input'])
})

test('worker never follows redirects with bearer credentials', async () => {
  let redirected = 0
  const target = await server((_req, res) => { redirected++; res.writeHead(204).end() })
  onTestFinished(() => close(target.instance))
  const origin = await server((_req, res) => { res.writeHead(302, { Location: target.url }).end() })
  onTestFinished(() => close(origin.instance))
  await assert.rejects(new MediaWorkerClient(origin.url, credential).heartbeat({ formats: [], signal: new AbortController().signal }), { code: 'INPUT_UNAVAILABLE' })
  assert.equal(redirected, 0)
})

test('oversized claim responses and unsafe worker configuration are rejected', async () => {
  const fixture = await server((_req, res) => { res.writeHead(200).end('x'.repeat(128 * 1024)) })
  onTestFinished(() => close(fixture.instance))
  await assert.rejects(new MediaWorkerClient(fixture.url, credential).claim(new AbortController().signal), { code: 'INPUT_UNAVAILABLE' })
  assert.throws(() => new MediaWorkerClient('http://user:password@localhost/', credential), /Invalid media worker configuration/)
  assert.throws(() => new MediaWorkerClient('http://localhost/?secret=value', credential), /Invalid media worker configuration/)
  assert.throws(() => new MediaWorkerClient('http://localhost/', 'bad\ntoken'), /Invalid media worker configuration/)
})
