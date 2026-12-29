import { afterAll, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import { Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'

const TOKEN = 'processing-worker-token-'.repeat(2)
const WORKER_ID = randomUUID()
const OWNER_ID = randomUUID()
const JOB_ID = randomUUID()

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  AI_ENABLED: 'false',
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { tokenHash } = require('../src/modules/workers/runtime.js') as typeof import('../src/modules/workers/runtime.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')

type Row = Record<string, any>

const workers = new Map<string, Row>()
const jobs = new Map<string, Row>()
let currentWorker: Row
let root: string
let base: string
let server: Server

function matchesJob(job: Row, where: Row): boolean {
  if (where.id !== undefined && job.id !== where.id) return false
  if (where.userId !== undefined && job.userId !== where.userId) return false
  if (where.workerId !== undefined && job.workerId !== where.workerId) return false
  if (where.status !== undefined && job.status !== where.status) return false
  if (where.leaseHash !== undefined && job.leaseHash !== where.leaseHash) return false
  if (where.targetWorkerId !== undefined && job.targetWorkerId !== where.targetWorkerId) return false
  if (typeof where.task === 'string' && job.task !== where.task) return false
  if (where.task?.in !== undefined && !where.task.in.includes(job.task)) return false
  if (where.leaseExpiresAt?.gt !== undefined && !(job.leaseExpiresAt > where.leaseExpiresAt.gt)) return false
  if (where.expiresAt?.gt !== undefined && !(job.expiresAt > where.expiresAt.gt)) return false
  if (where.OR !== undefined && !where.OR.some((clause: Row) => matchesJob(job, clause))) return false
  return true
}

function applyData(job: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (key === 'attempt' && value !== null && typeof value === 'object' && 'increment' in value) {
      job.attempt += Number((value as Row).increment)
    } else {
      job[key] = value
    }
  }
}

const db = {
  registeredWorker: {
    findFirst: async ({ where }: Row) => {
      const row = [...workers.values()].find(worker =>
        (where.id === undefined || worker.id === where.id) &&
        (where.userId === undefined || worker.userId === where.userId) &&
        (where.credentialHash === undefined || worker.credentialHash === where.credentialHash))
      return row === undefined ? null : { ...row, user: row.user }
    },
    updateMany: async ({ where, data }: Row) => {
      let count = 0
      for (const worker of workers.values()) {
        if (where.id !== undefined && worker.id !== where.id) continue
        if (where.userId !== undefined && worker.userId !== where.userId) continue
        if (where.status !== undefined && worker.status !== where.status) continue
        if (where.credentialHash !== undefined && worker.credentialHash !== where.credentialHash) continue
        Object.assign(worker, data)
        if (data.processingCapabilities === Prisma.DbNull) worker.processingCapabilities = null
        count++
      }
      return { count }
    },
  },
  processingJob: {
    findFirst: async ({ where }: Row) => {
      const row = [...jobs.values()].find(job => matchesJob(job, where))
      return row === undefined ? null : { ...row }
    },
    findMany: async ({ where, take }: Row) => {
      const rows = [...jobs.values()].filter(job => matchesJob(job, where))
      rows.sort((left, right) => right.priority - left.priority ||
        left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id))
      return rows.slice(0, take ?? rows.length).map(row => ({ ...row }))
    },
    updateMany: async ({ where, data }: Row) => {
      let count = 0
      for (const job of jobs.values()) {
        if (!matchesJob(job, where)) continue
        applyData(job, data)
        count++
      }
      return { count }
    },
    count: async ({ where }: Row) => [...jobs.values()].filter(job => matchesJob(job, where)).length,
  },
  $queryRaw: async () => [{ id: currentWorker.id }],
}

function addWorker() {
  const now = new Date()
  currentWorker = {
    id: WORKER_ID,
    userId: OWNER_ID,
    name: 'Processing worker',
    status: 'active',
    managedKey: null,
    credentialHash: tokenHash(TOKEN),
    processingGrants: ['image.rendition'],
    processingTasks: ['image.rendition'],
    processingHeartbeatAt: now,
    processingConcurrency: 1,
    processingResources: null,
    processingCapabilities: null,
    user: { status: 'active', role: 'admin' },
  }
  workers.set(currentWorker.id, currentWorker)
}

function addJob() {
  const now = new Date()
  const job = {
    id: JOB_ID,
    userId: OWNER_ID,
    task: 'image.rendition',
    status: 'queued',
    params: { width: 640 },
    result: null,
    inputBytes: 5n,
    priority: 2,
    workerId: null,
    targetWorkerId: null,
    executionMode: 'automatic',
    fallbackAt: new Date(now.getTime() + 60_000),
    leaseHash: null,
    leaseExpiresAt: null,
    attempt: 0,
    progressPercent: null,
    etaAt: null,
    errorCode: null,
    createdAt: now,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 5 * 60_000),
  }
  jobs.set(job.id, job)
  return job
}

function heartbeatBody(overrides: Row = {}) {
  return { protocolVersion: 2, capabilities: { tasks: ['image.rendition'], concurrency: 1, ...overrides } }
}

async function call(
  method: string,
  path: string,
  options: { token?: string; lease?: string; body?: unknown; raw?: string } = {},
) {
  const headers: Record<string, string> = {}
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`
  if (options.lease !== undefined) headers['X-Worker-Lease'] = options.lease
  let body: string | undefined
  if (options.raw !== undefined) {
    headers['Content-Type'] = 'application/octet-stream'
    body = options.raw
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const response = await fetch(`${base}${path}`, { method, headers, body })
  const text = await response.text()
  return {
    status: response.status,
    headers: response.headers,
    text,
    json: () => JSON.parse(text) as Row,
  }
}

function heartbeat(overrides: Row = {}) {
  return call('POST', '/heartbeat', { token: TOKEN, body: heartbeatBody(overrides) })
}

function claim() {
  return call('POST', '/claim', { token: TOKEN, body: {} })
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'processing-http-'))
  process.env.RENDITION_ROOT = root
  const { processingRouter } = require('../src/modules/workers/processing.routes.js') as typeof import('../src/modules/workers/processing.routes.js')
  Reflect.set(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run(db))
  Reflect.set(prisma.registeredWorker, 'findFirst', db.registeredWorker.findFirst)
  Reflect.set(prisma.registeredWorker, 'updateMany', db.registeredWorker.updateMany)
  Reflect.set(prisma.processingJob, 'findFirst', db.processingJob.findFirst)
  Reflect.set(prisma.processingJob, 'findMany', db.processingJob.findMany)
  Reflect.set(prisma.processingJob, 'updateMany', db.processingJob.updateMany)
  Reflect.set(prisma.processingJob, 'count', db.processingJob.count)
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use('/worker/v2/processing', processingRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/worker/v2/processing`
})

beforeEach(async () => {
  workers.clear()
  jobs.clear()
  addWorker()
  addJob()
  const workspace = join(root, 'processing-v2', JOB_ID)
  await rm(workspace, { recursive: true, force: true })
  await mkdir(join(workspace, 'output'), { recursive: true })
  await writeFile(join(workspace, 'input'), 'hello')
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
  await rm(root, { recursive: true, force: true })
})

test('processing heartbeat authenticates and validates explicit tasks and resources', async () => {
  const missing = await call('POST', '/heartbeat', { body: heartbeatBody() })
  assert.equal(missing.status, 401)
  assert.equal(missing.json().code, 'PROCESSING_AUTH')
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer')
  assert.equal(missing.headers.get('cache-control'), 'private, no-store')
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')

  const invalid = await heartbeat({ concurrency: 9 })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.json().code, 'VALIDATION_ERROR')

  const aiTask = await heartbeat({ tasks: ['ai.preview'] })
  assert.equal(aiTask.status, 401)
  assert.equal(aiTask.json().code, 'PROCESSING_AUTH')

  const valid = await heartbeat({
    resources: { cpuPercent: 50, memoryBytes: 1024, hostId: 'host-1' },
    capabilities: { gpu: 'cuda' },
  })
  assert.equal(valid.status, 200)
  assert.deepEqual(valid.json(), {})
  assert.equal(currentWorker.processingConcurrency, 1)
  assert.deepEqual(currentWorker.processingResources, { cpuPercent: 50, memoryBytes: 1024, hostId: 'host-1' })
  assert.deepEqual(currentWorker.processingCapabilities, { gpu: 'cuda' })
})

test('native heartbeat rejects legacy and malformed envelopes and accepts active ordinary owners', async () => {
  currentWorker.user.role = 'user'
  const legacy = await call('POST', '/heartbeat', {
    token: TOKEN, body: { tasks: ['image.rendition'], concurrency: 1 },
  })
  assert.equal(legacy.status, 400)
  const extra = await call('POST', '/heartbeat', {
    token: TOKEN, body: { ...heartbeatBody(), extra: true },
  })
  assert.equal(extra.status, 400)
  assert.equal((await heartbeat()).status, 200)
})

test('strict builtin-only routing never dispatches to an external worker', async () => {
  const job = jobs.get(JOB_ID)
  assert.ok(job)
  job.executionMode = 'builtin-only'
  job.fallbackAt = new Date(0)
  assert.equal((await heartbeat()).status, 200)
  assert.deepEqual((await claim()).json(), { job: null })
})

test('claim leases one job, hashes the token and enforces capacity', async () => {
  assert.equal((await heartbeat()).status, 200)
  const first = await claim()
  assert.equal(first.status, 200)
  const job = first.json().job
  assert.equal(job.id, JOB_ID)
  assert.equal(job.task, 'image.rendition')
  assert.deepEqual(job.params, { width: 640 })
  assert.equal(job.inputBytes, '5')
  assert.equal(typeof job.leaseToken, 'string')
  assert.equal(job.leaseToken.length > 0, true)

  const stored = jobs.get(JOB_ID)
  assert.ok(stored)
  assert.equal(stored.status, 'leased')
  assert.equal(stored.workerId, WORKER_ID)
  assert.equal(stored.attempt, 1)
  assert.equal(stored.leaseHash, tokenHash(job.leaseToken))
  assert.notEqual(stored.leaseHash, job.leaseToken)
  assert.equal(stored.leaseExpiresAt <= stored.expiresAt, true)

  const second = await claim()
  assert.equal(second.status, 200)
  assert.deepEqual(second.json(), { job: null })
})

test('input and output stay lease-bound and output names stay flat', async () => {
  assert.equal((await heartbeat()).status, 200)
  const leased = (await claim()).json().job
  const lease = leased.leaseToken as string

  const input = await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease })
  assert.equal(input.status, 200)
  assert.equal(input.text, 'hello')
  assert.equal(input.headers.get('content-type'), 'application/octet-stream')
  assert.equal(input.headers.get('content-length'), '5')

  const stale = await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease: 'wrong-lease' })
  assert.equal(stale.status, 409)
  assert.equal(stale.json().code, 'LEASE_STALE')

  const output = await call('PUT', `/jobs/${JOB_ID}/output/segment-0001.ts`, {
    token: TOKEN, lease, raw: 'abc',
  })
  assert.equal(output.status, 200)
  assert.deepEqual(output.json(), {})
  assert.equal(await readFile(join(root, 'processing-v2', JOB_ID, 'output', 'segment-0001.ts'), 'utf8'), 'abc')

  const traversal = await call('PUT', `/jobs/${JOB_ID}/output/%2e%2e%2foutside`, {
    token: TOKEN, lease, raw: 'bad',
  })
  assert.equal(traversal.status, 400)
  assert.equal(traversal.json().code, 'VALIDATION_ERROR')

  const completed = await call('POST', `/jobs/${JOB_ID}/complete`, {
    token: TOKEN, lease, body: { result: { ok: true } },
  })
  assert.equal(completed.status, 200)
  assert.deepEqual(completed.json(), {})
  const storedJob = jobs.get(JOB_ID)
  assert.ok(storedJob)
  assert.equal(storedJob.status, 'completed')
  assert.deepEqual(storedJob.result, { ok: true })

  const renew = await call('POST', `/jobs/${JOB_ID}/renew`, {
    token: TOKEN, lease, body: { progressPercent: 50 },
  })
  assert.equal(renew.status, 409)
  assert.equal(renew.json().code, 'LEASE_STALE')
})

test('video output accepts more than 64 files and enforces configured byte boundaries', async () => {
  const job = jobs.get(JOB_ID)
  assert.ok(job)
  job.task = 'video.rendition'
  currentWorker.processingGrants = ['video.rendition']
  currentWorker.processingTasks = ['video.rendition']
  process.env.VIDEO_OUTPUT_FILE_BYTES = '3'
  process.env.VIDEO_OUTPUT_TOTAL_BYTES = '72'
  try {
    assert.equal((await heartbeat({ tasks: ['video.rendition'] })).status, 200)
    const lease = (await claim()).json().job.leaseToken as string
    for (let index = 0; index < 70; index++) {
      const result = await call('PUT', `/jobs/${JOB_ID}/output/seg-${index}.m4s`, { token: TOKEN, lease, raw: 'x' })
      assert.equal(result.status, 200)
    }
    assert.equal((await call('PUT', `/jobs/${JOB_ID}/output/large.mp4`, { token: TOKEN, lease, raw: 'xxxx' })).status, 413)
    assert.equal((await call('PUT', `/jobs/${JOB_ID}/output/last.m4s`, { token: TOKEN, lease, raw: 'xx' })).status, 200)
    assert.equal((await call('PUT', `/jobs/${JOB_ID}/output/extra.m4s`, { token: TOKEN, lease, raw: 'x' })).status, 413)
    assert.equal((await call('PUT', `/jobs/${JOB_ID}/output/last.m4s`, { token: TOKEN, lease, raw: 'x' })).status, 200)
  } finally {
    delete process.env.VIDEO_OUTPUT_FILE_BYTES
    delete process.env.VIDEO_OUTPUT_TOTAL_BYTES
  }
})

test('non-video output retains the 64-file limit', async () => {
  assert.equal((await heartbeat()).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  const output = join(root, 'processing-v2', JOB_ID, 'output')
  for (let index = 0; index < 64; index++) await writeFile(join(output, `file-${index}`), 'x')
  const result = await call('PUT', `/jobs/${JOB_ID}/output/extra.webp`, { token: TOKEN, lease, raw: 'x' })
  assert.equal(result.status, 413)
})

test('complete refuses while another process holds the workspace lock', async () => {
  assert.equal((await heartbeat()).status, 200)
  const leased = (await claim()).json().job
  const lease = leased.leaseToken as string
  const lockPath = join(root, 'processing-v2', JOB_ID, '.workspace.lock')
  await writeFile(lockPath, 'other-process')
  const completed = await call('POST', `/jobs/${JOB_ID}/complete`, {
    token: TOKEN, lease, body: { result: { ok: true } },
  })
  assert.equal(completed.status, 409)
  assert.equal(completed.json().code, 'WORKSPACE_BUSY')
  const storedJob = jobs.get(JOB_ID)
  assert.ok(storedJob)
  assert.equal(storedJob.status, 'leased')
})

test('priority aging promotes old low-priority jobs', async () => {
  const { priorityScore } = require('../src/modules/workers/processing.routes.js') as typeof import('../src/modules/workers/processing.routes.js')
  const now = new Date()
  const old = new Date(now.getTime() - 10 * 60_000)
  assert.equal(priorityScore({ priority: 0, createdAt: old }, now) > priorityScore({ priority: 3, createdAt: now }, now), true)
})


test('range-only AI preview requires an explicit capable worker and live producer and lease', async () => {
  const { env } = await import('../src/config/env.js')
  const { registerRange, discardRange } = await import('../src/modules/workers/processing-range.js')
  const { ProcessingWorkerClient } = await import('../src/modules/processing-worker/client.js')
  const size = 10 * 1024 ** 3
  const previous = env.AI_ENABLED
  env.AI_ENABLED = true
  onTestFinished(() => { env.AI_ENABLED = previous; discardRange(JOB_ID) })
  const row = jobs.get(JOB_ID)
  assert.ok(row)
  Object.assign(row, { task: 'ai.preview', params: { inputMode: 'range', sizeBytes: size }, inputBytes: BigInt(size) })
  currentWorker.processingGrants = ['ai.preview']
  await rm(join(root, 'processing-v2', JOB_ID, 'input'))
  let reads = 0
  let checks = 0
  const producer = new AbortController()
  registerRange(JOB_ID, {
    size, signal: producer.signal,
    check: async () => { checks++ },
    read: async ({ start, end, total }) => {
      assert.equal(start, size - 4)
      assert.equal(end, size - 1)
      assert.equal(total, size)
      await new Promise(resolve => setTimeout(resolve, 20))
      reads++
      return Buffer.from('tail')
    },
  })
  const tasks = ['ai.preview']
  assert.equal((await heartbeat({ tasks })).status, 200)
  assert.equal((await claim()).json().job, null)
  const capabilities = { tasks: [{ task: 'ai.preview', rangeInput: true, maxInputBytes: '8388608' }] }
  assert.equal((await heartbeat({ tasks, capabilities })).status, 200)
  const client = new ProcessingWorkerClient(base, TOKEN)
  const signal = new AbortController().signal
  const leased = await client.claim(signal, '8388608')
  assert.ok(leased)
  const options = { start: size - 4, end: size - 1, total: size, signal }
  assert.equal((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease: leased.leaseToken })).status, 416)
  await assert.rejects(client.readRange({ ...leased, leaseToken: 'wrong-lease' }, options))
  assert.equal((await client.readRange(leased, options)).toString(), 'tail')
  assert.equal(checks, 2)
  discardRange(JOB_ID)
  await assert.rejects(client.readRange(leased, options))
  assert.equal(reads, 1)
})


test('range relay rejects bytes when recovery becomes restricted during the read', async () => {
  const { env } = await import('../src/config/env.js')
  const { registerRange, discardRange } = await import('../src/modules/workers/processing-range.js')
  const { ProcessingWorkerClient } = await import('../src/modules/processing-worker/client.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const previous = env.AI_ENABLED
  const oldEnforce = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findFile = prisma.file.findFirst
  const findRecovery = prisma.mediaRecoveryJob.findFirst
  env.AI_ENABLED = true
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  let restricted = false
  const file = { id: 'file', userId: OWNER_ID, connectedAccountId: 'account', provider: 's3', providerFileId: 'key',
    mimeType: 'video/mp4', sizeBytes: 4n, checksum: null, status: 'active', deletedAt: null,
    connectedAccount: { id: 'account', userId: OWNER_ID, status: 'connected', provider: 's3' } }
  prisma.file.findFirst = (async () => file) as unknown as typeof findFile
  prisma.mediaRecoveryJob.findFirst = (async () => restricted ? { sourceSha256: 'digest', file: { contentSha256: 'digest' } } : null) as typeof findRecovery
  onTestFinished(() => {
    env.AI_ENABLED = previous
    prisma.file.findFirst = findFile
    prisma.mediaRecoveryJob.findFirst = findRecovery
    if (oldEnforce === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = oldEnforce
    discardRange(JOB_ID)
  })
  const row = jobs.get(JOB_ID)
  assert.ok(row)
  Object.assign(row, { task: 'ai.preview', params: { inputMode: 'range', sizeBytes: 4 }, inputBytes: 4n })
  currentWorker.processingGrants = ['ai.preview']
  await writeFile(join(root, 'processing-v2', JOB_ID, 'source.json'), JSON.stringify({ id: file.id, version: sourceVersion(file as any), etag: 'etag' }))
  registerRange(JOB_ID, { size: 4, signal: new AbortController().signal, check: async () => {},
    read: async () => { restricted = true; return Buffer.from('data') } })
  const tasks = ['ai.preview']
  const capabilities = { tasks: [{ task: 'ai.preview', rangeInput: true, maxInputBytes: '8388608' }] }
  assert.equal((await heartbeat({ tasks, capabilities })).status, 200)
  const client = new ProcessingWorkerClient(base, TOKEN)
  const signal = new AbortController().signal
  const leased = await client.claim(signal, '8388608')
  assert.ok(leased)
  await assert.rejects(client.readRange(leased, { start: 0, end: 3, total: 4, signal }))
})


const { promisify } = await import('node:util')
const { execFile } = await import('node:child_process')
const exec = promisify(execFile)
const encoders = await exec('ffmpeg', ['-hide_banner', '-encoders']).catch(() => null)

test.skipIf(!encoders?.stdout.includes('libx264') || !encoders.stdout.includes('libwebp'))('external-only HLS travels through the worker HTTP loop into playable, verified artifacts', async () => {
  const { stat, readdir } = await import('node:fs/promises')
  const { ProcessingWorkerClient } = await import('../src/modules/processing-worker/client.js')
  const { processProcessingJob } = await import('../src/modules/processing-worker/runner.js')
  const { validateVideoResult } = await import('../src/modules/renditions/remote-artifacts.js')
  const previous = process.env.WORKER_MODE
  process.env.WORKER_MODE = 'external-only'
  onTestFinished(() => {
    if (previous === undefined) delete process.env.WORKER_MODE
    else process.env.WORKER_MODE = previous
  })
  const directory = join(root, 'processing-v2', JOB_ID)
  const input = join(directory, 'input')
  await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=size=320x1080:rate=1:duration=132',
    '-c:v', 'mpeg4', '-threads:v', '1', '-f', 'mp4', input], { timeout: 90_000 })
  const size = (await stat(input)).size
  const row = jobs.get(JOB_ID)
  assert.ok(row)
  Object.assign(row, { task: 'video.rendition', params: { mimeType: 'video/mp4', sizeBytes: String(size), tiers: '720,1080' },
    inputBytes: BigInt(size), executionMode: 'external-only' })
  currentWorker.processingGrants = ['video.rendition']
  const client = new ProcessingWorkerClient(base, TOKEN)
  const signal = AbortSignal.timeout(60_000)
  await client.heartbeat(['video.rendition'], { signal, concurrency: 1 })
  assert.equal(await client.claim(signal, String(size - 1)), null)
  const leased = await client.claim(signal, String(size))
  assert.ok(leased)
  await processProcessingJob(client, { job: leased, signal })
  assert.equal(row.status, 'completed')
  const output = join(directory, 'output')
  const verified = await validateVideoResult({ directory: output, result: row.result, maxBytes: 1_073_741_824, signal })
  assert.ok(verified.names.length > 64)
  assert.equal(verified.names.length, (await readdir(output)).length)
  assert.equal(verified.rendered.hls, 'master.m3u8')
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_entries', 'stream=height', '-of', 'csv=p=0', join(output, 'master.m3u8')])
  assert.match(stdout, /720/)
  assert.match(stdout, /1080/)
}, 120_000)
