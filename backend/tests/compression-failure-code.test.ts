import { mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@127.0.0.1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  TRUSTED_COMPRESSION_WORKER_ID: 'worker-1' })

const attempts: { code: string; outcome: string }[] = []
mock.module('../src/modules/compression/auth.js', () => ({
  authenticate: async (token: string) => {
    if (token !== 'worker-token') throw new Error('bad token')
    return { id: 'worker-1', userId: 'owner-1', tasks: ['image.compress'] }
  },
  heartbeat: async () => {},
  MAX_COMPRESSION_CONCURRENCY: 4,
}))
mock.module('../src/modules/compression/scheduler.js', () => ({
  claim: async () => null,
  checkLease: async () => ({ id: 'job-row', workerId: 'worker-1', userId: 'owner-1', attempt: 1 }),
  renew: async () => {},
}))
mock.module('../src/modules/compression/publication.js', () => ({
  endAttempt: async (_job: unknown, input: { code: string; outcome: string }) => { attempts.push(input) },
  decide: async () => {},
  review: async () => ({}),
}))

const { compressionWorker } = require('../src/modules/compression/worker.routes.js') as typeof import('../src/modules/compression/worker.routes.js')
const { CompressionWorkerClient, CompressionWorkerError } = require('../src/modules/compressor/client.js') as typeof import('../src/modules/compressor/client.js')
const { processCompressionJob } = require('../src/modules/compressor/runner.js') as typeof import('../src/modules/compressor/runner.js')
const { FAILURE_CODES, isFailureCode } = require('../src/modules/compressor/client-protocol.js') as typeof import('../src/modules/compressor/client-protocol.js')
const expressModule = require('express') as typeof import('express')
const express = (expressModule as unknown as { default?: typeof import('express') }).default ?? expressModule

const credential = 'compression-credential-for-test-only'
const lease = 'lease-token-for-test-only'
const JOB_ID = '11111111-1111-4111-8111-111111111111'

function jobRow(overrides: Record<string, unknown> = {}) {
  return { id: 'job-1', task: 'image.compress' as const, mimeType: 'image/png', sizeBytes: '1000', leaseToken: lease, ...overrides }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw === '' ? undefined : JSON.parse(raw) as unknown
}

async function listen(server: ReturnType<typeof createServer>, prefix: string) {
  void prefix
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return `http://127.0.0.1:${address.port}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

test('client fail sends only allowlisted codes and omits the code otherwise', async () => {
  const bodies: unknown[] = []
  const server = createServer(async (req, res) => {
    bodies.push(await readBody(req))
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  const base = await listen(server, '/worker/v2/compression')
  const client = new CompressionWorkerClient(`${base}/worker/v2/compression`, credential)
  const signal = new AbortController().signal
  const job = jobRow()
  await client.fail({ job, signal, code: 'OUTPUT_FAILED' })
  await client.fail({ job, signal })
  await client.fail({ job, signal, code: 'x; drop' as never })
  await client.fail({ job, signal, code: 'LEASE_LOST' as never })
  assert.deepEqual(bodies, [{ code: 'OUTPUT_FAILED' }, {}, {}, {}])
  assert.equal(isFailureCode('OUTPUT_FAILED'), true)
  assert.equal(isFailureCode('WORKER_FAILED'), true)
  assert.equal(isFailureCode('LEASE_LOST'), false)
  assert.equal(isFailureCode('x; drop'), false)
  assert.ok(FAILURE_CODES.includes('OUTPUT_FAILED'))
})

test('runner forwards the real worker code and keeps lease loss silent', async () => {
  const failed: Array<{ id: string; code: unknown }> = []
  const skipped: unknown[] = []
  const baseClient = {
    heartbeat: async () => {},
    claim: async () => null,
    renew: async () => {},
    downloadInput: async () => { throw new CompressionWorkerError('OUTPUT_FAILED') },
    skip: async (options: unknown) => { skipped.push(options) },
    fail: async ({ job, code }: { job: { id: string }; code?: unknown }) => { failed.push({ id: job.id, code }) },
    openOutput: async () => ({ offset: 0, chunkSize: 1024 }),
    putOutput: async () => 0,
    uploadOutput: async () => {},
    complete: async () => {},
  }
  const signal = new AbortController().signal
  await processCompressionJob(baseClient, { job: jobRow(), signal, options: { engines: { image: async () => 'encoded' } } })
  assert.deepEqual(failed, [{ id: 'job-1', code: 'OUTPUT_FAILED' }])
  assert.deepEqual(skipped, [])

  const leaseClient = { ...baseClient, downloadInput: async () => { throw new CompressionWorkerError('LEASE_LOST') } }
  await processCompressionJob(leaseClient, { job: jobRow(), signal, options: { engines: { image: async () => 'encoded' } } })
  assert.deepEqual(failed, [{ id: 'job-1', code: 'OUTPUT_FAILED' }], 'LEASE_LOST must not add a fail call')

  const genericClient = { ...baseClient, downloadInput: async () => { throw new Error('provider-secret-detail') } }
  await processCompressionJob(genericClient, { job: jobRow(), signal, options: { engines: { image: async () => 'encoded' } } })
  assert.deepEqual(failed.at(-1), { id: 'job-1', code: 'WORKER_FAILED' })
})

test('fail, cancel and retry routes store the supplied code or default to WORKER_FAILED', async () => {
  const app = express()
  app.use(express.json())
  app.use('/worker/v2/compression', compressionWorker)
  app.use((error: unknown, _req: unknown, res: ServerResponse, _next: unknown) => {
    const isZod = isRecord(error) && error.name === 'ZodError'
    const status = isZod ? 400 : isRecord(error) && typeof error.status === 'number' ? error.status : 500
    const code = isZod ? 'VALIDATION_ERROR' : isRecord(error) && typeof error.code === 'string' ? error.code : 'INTERNAL'
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ code }))
  })
  const server = createServer(app)
  const base = await listen(server, '/worker/v2/compression')
  const headers = { Authorization: 'Bearer worker-token', 'X-Worker-Lease': lease, 'Content-Type': 'application/json' }
  async function post(path: string, body?: unknown) {
    attempts.length = 0
    const res = await fetch(`${base}/worker/v2/compression/jobs/${JOB_ID}/${path}`, {
      method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    return res
  }

  let res = await post('fail', { code: 'OUTPUT_FAILED' })
  assert.equal(res.status, 200)
  assert.deepEqual(attempts, [{ code: 'OUTPUT_FAILED', outcome: 'retry' }])

  res = await post('fail', {})
  assert.equal(res.status, 200)
  assert.deepEqual(attempts, [{ code: 'WORKER_FAILED', outcome: 'retry' }])

  res = await post('fail')
  assert.equal(res.status, 200)
  assert.deepEqual(attempts, [{ code: 'WORKER_FAILED', outcome: 'retry' }])

  res = await post('cancel', { code: 'INVALID_OUTPUT' })
  assert.equal(res.status, 200)
  assert.deepEqual(attempts, [{ code: 'INVALID_OUTPUT', outcome: 'retry' }])

  res = await post('retry', {})
  assert.equal(res.status, 200)
  assert.deepEqual(attempts, [{ code: 'WORKER_FAILED', outcome: 'retry' }])

  for (const bogus of [{ code: 'x; drop' }, { code: 'provider secret detail' }, { code: 'LEASE_LOST' }, { code: 42 }, { code: 'OUTPUT_FAILED', extra: 'leak' }]) {
    res = await post('fail', bogus)
    assert.equal(res.status, 400, `bogus ${JSON.stringify(bogus)} must be rejected`)
    assert.deepEqual(await res.json(), { code: 'VALIDATION_ERROR' })
    assert.deepEqual(attempts, [], 'rejected bodies must never reach endAttempt')
  }
})
