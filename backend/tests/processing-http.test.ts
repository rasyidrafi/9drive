import { afterAll, beforeAll, beforeEach, onTestFinished, spyOn, test } from 'bun:test'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import * as filesystem from 'node:fs/promises'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { createOpenApiValidator } from './openapi-schema-fixture.js'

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
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')

type Row = Record<string, any>

const workers = new Map<string, Row>()
const jobs = new Map<string, Row>()
let currentWorker: Row
let root: string
let base: string
let server: Server
let sourceFile: Row
const outputSizes = new Map<string, number>()
let headSizeOffset = 0
let onHead: (() => void) | undefined
const digest = 'a'.repeat(64)
const fileForInput = (size = 5n) => ({ id: 'source', userId: OWNER_ID, connectedAccountId: 'account', provider: 's3',
  providerFileId: 'original', sizeBytes: size, checksum: null, mimeType: 'image/jpeg', status: 'active', deletedAt: null,
  compressedVersion: null, connectedAccount: { id: 'account', userId: OWNER_ID, status: 'connected', provider: 's3' } })
async function writeSource() {
  await writeFile(join(root, 'processing-v2', JOB_ID, 'source.json'), JSON.stringify({
    id: sourceFile.id, version: sourceVersion(sourceFile as never), etag: '"fixture-etag"',
  }))
}
async function ticket(lease: string, name: string, bytes: number, action: 'sign' | 'ack' = 'sign') {
  if (action === 'ack') outputSizes.set(name, bytes)
  return await call('POST', `/jobs/${JOB_ID}/output/${name}`, { token: TOKEN, lease, body: { action, bytes, digest } })
}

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
  s3StorageConfig: { findFirst: async () => ({ quotaBytes: null }) },
  file: {
    findFirst: async ({ where }: Row) => sourceFile?.id === where.id && sourceFile?.userId === where.userId &&
      sourceFile?.connectedAccountId === where.connectedAccountId && sourceFile?.providerFileId === where.providerFileId ? sourceFile : null,
  },
  privateArtifact: {
    findUnique: async () => null,
    create: async ({ data }: Row) => ({ ...data, deleteAfter: null }),
    updateMany: async () => ({ count: 1 }),
  },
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
    executionMode: 'external-only',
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
  options: { token?: string; lease?: string; range?: string; body?: unknown; raw?: string } = {},
) {
  const headers: Record<string, string> = {}
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`
  if (options.lease !== undefined) headers['X-Worker-Lease'] = options.lease
  if (options.range !== undefined) headers.Range = options.range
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
  const encrypted = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ region: 'us-east-1',
    endpoint: 'https://storage.example.test', forcePathStyle: true, bucket: 'fixture',
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted }))
  Reflect.set(prisma.file, 'findFirst', async ({ where }: Row) =>
    sourceFile?.id === where.id && sourceFile?.userId === where.userId && sourceFile?.provider === where.provider ? sourceFile : null)
  spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    onHead?.()
    const key = command.input.Key!
    const name = key.split('/').at(-2)!
    const actualDigest = key.split('/').at(-1)!
    const mime = name.endsWith('.m4s') ? 'video/iso.segment' : name.endsWith('.mp4') ? 'video/mp4' : name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'image/webp'
    return { ETag: '"fixture-etag"', ContentLength: (outputSizes.get(name) ?? 0) + headSizeOffset, ContentType: mime,
      ChecksumSHA256: Buffer.from(actualDigest, 'hex').toString('base64'), $metadata: { httpStatusCode: 200 } }
  }) as typeof S3Client.prototype.send)
  Reflect.set(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run(db))
  Reflect.set(prisma.privateArtifact, 'updateMany', db.privateArtifact.updateMany)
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
  sourceFile = fileForInput()
  outputSizes.clear()
  headSizeOffset = 0
  onHead = undefined
  await writeSource()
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
  assert.equal((await heartbeat()).status, 200)
  assert.deepEqual((await claim()).json(), { job: null })
})

test('published processing claim schema accepts serialized legacy and events-v1 ai.preview claims and stays closed', async () => {
  const { env } = await import('../src/config/env.js')
  const { remotePreviewFrames } = await import('../src/modules/ai/still-preview-remote.js')
  const document = JSON.parse(await readFile('../contracts/worker/v2/openapi.json', 'utf8')) as Record<string, any>
  const validate = createOpenApiValidator(document)
  const claimSchema = document.components.schemas.ProcessingClaimResponse
  const paramsSchema = document.components.schemas.ProcessingJob.oneOf
    .find((entry: any) => entry.properties?.task?.const === 'ai.preview').properties.params
  const previousAI = env.AI_ENABLED
  const previousVideoFace = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  const previousFindFirst = prisma.file.findFirst
  env.AI_ENABLED = true
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  Reflect.set(prisma.file, 'findFirst', async ({ where }: Row) =>
    sourceFile?.id === where.id && sourceFile?.userId === where.userId ? sourceFile : null)
  onTestFinished(() => {
    env.AI_ENABLED = previousAI
    if (previousVideoFace === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = previousVideoFace
    Reflect.set(prisma.file, 'findFirst', previousFindFirst)
  })
  currentWorker.processingGrants = ['ai.preview']
  currentWorker.processingTasks = ['ai.preview']

  async function producedParams(input: {
    mimeType: string
    task?: string
    adaptiveFace?: boolean
    faceSampling?: 'events-v1'
  }): Promise<Record<string, unknown>> {
    sourceFile = { ...fileForInput(100n), mimeType: input.mimeType }
    let captured: Record<string, unknown> | undefined
    await assert.rejects(remotePreviewFrames({
      file: sourceFile as never,
      task: input.task ?? 'face.analysis',
      mimeType: input.mimeType,
      edge: 1536,
      singleFrame: false,
      ...(input.adaptiveFace === undefined ? {} : { adaptiveFace: input.adaptiveFace }),
      ...(input.faceSampling === undefined ? {} : { faceSampling: input.faceSampling }),
      signal: new AbortController().signal,
      authorize: async () => true,
      dispatch: async request => {
        captured = request.params
        throw new Error('capture only')
      },
    }), /capture only/)
    assert.ok(captured)
    return captured
  }

  async function claimPayload(params: Record<string, unknown>): Promise<Record<string, any>> {
    jobs.clear()
    const row = addJob()
    Object.assign(row, { task: 'ai.preview', params, inputBytes: 100n })
    assert.equal((await heartbeat({
      tasks: ['ai.preview'],
      capabilities: { tasks: [{ task: 'ai.preview', rangeInput: true, maxInputBytes: '10737418240' }] },
    })).status, 200)
    const response = await claim()
    assert.equal(response.status, 200)
    const payload = response.json()
    assert.equal(payload.job.task, 'ai.preview')
    assert.ok(validate(claimSchema, payload), `claim payload should match published schema: ${JSON.stringify(payload)}`)
    assert.ok(validate(paramsSchema, payload.job.params))
    return payload
  }

  const legacyImage = await producedParams({ mimeType: 'image/webp', adaptiveFace: true })
  const legacyOcr = await producedParams({ mimeType: 'image/png', task: 'image.ocr', adaptiveFace: false })
  const eventImage = await producedParams({ mimeType: 'image/webp', adaptiveFace: true, faceSampling: 'events-v1' })
  const eventVideo = await producedParams({ mimeType: 'video/mp4', adaptiveFace: true, faceSampling: 'events-v1' })
  assert.equal(legacyImage.adaptiveFace, true)
  assert.equal(legacyOcr.adaptiveFace, false)
  assert.equal(eventImage.adaptiveFace, 'events-v1')
  assert.equal(eventVideo.adaptiveFace, 'events-v1')
  await claimPayload(legacyImage)
  await claimPayload(legacyOcr)
  const eventPayload = await claimPayload(eventImage)
  await claimPayload(eventVideo)

  const eventJob = eventPayload.job
  for (const adaptiveFace of ['events-v2', 'EVENTS-V1', 'v1', '', null, 1]) {
    assert.equal(validate(claimSchema, {
      job: { ...eventJob, params: { ...eventJob.params, adaptiveFace } },
    }), false, `adaptiveFace ${String(adaptiveFace)} should be rejected`)
  }
  for (const changes of [
    { mediaTask: 'image.ocr' },
    { singleFrame: true },
    { edge: 384 },
    { mimeType: 'image/png' },
    { mimeType: 'video/x-matroska' },
    { extra: true },
  ]) {
    assert.equal(validate(claimSchema, {
      job: { ...eventJob, params: { ...eventJob.params, ...changes } },
    }), false, `events-v1 with ${JSON.stringify(changes)} should be rejected`)
  }

  const completeSchema = document.components.schemas.ProcessingCompleteRequest
  assert.ok(validate(completeSchema, { result: { frames: [{ file: 'frame-0.webp', timestampMs: 0 }] } }))
  assert.equal(validate(completeSchema, { result: [] }), false)
  assert.equal(validate(completeSchema, { result: {}, extra: true }), false)

  const manifestSchema = document.paths['/api/worker/v2/ai/jobs/{id}/input'].get.responses['200'].content['application/json'].schema
  const manifestFrame = (index: number) => ({
    url: `https://example.test/${index}.webp`, bytes: 123, sha256: 'a'.repeat(64), mimeType: 'image/webp',
  })
  assert.ok(validate(manifestSchema, { frames: Array.from({ length: 12 }, (_, index) => manifestFrame(index)) }))
  assert.equal(validate(manifestSchema, { frames: Array.from({ length: 13 }, (_, index) => manifestFrame(index)) }), false)
  assert.equal(validate(manifestSchema, { frames: [{ ...manifestFrame(0), bytes: 2_097_153 }] }), false)
  assert.equal(validate(manifestSchema, { frames: [{ ...manifestFrame(0), extra: true }] }), false)

  const completeJobSchema = document.components.schemas.CompleteJobRequest
  const quality = { size: 0.5, sharpness: 0.5, exposure: 0.5, pose: 0.5, visibility: 0.5 }
  const face = { frameIndex: 11, box: [0, 0, 1, 1], score: 0.9, vector: [1], quality }
  assert.ok(validate(completeJobSchema, { schemaVersion: 4, result: { faces: [face] } }))
  assert.equal(validate(completeJobSchema, { schemaVersion: 4, result: { faces: [{ ...face, frameIndex: 12 }] } }), false)
  assert.equal(validate(completeJobSchema, { schemaVersion: 4, result: { faces: [{ ...face, extra: true }] } }), false)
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

test('input and output use lease-bound direct HTTPS tickets and reject legacy bytes', async () => {
  assert.equal((await heartbeat()).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  const input = await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease })
  assert.equal(input.status, 200)
  assert.equal(input.headers.get('x-9drive-input'), 's3')
  const inputUrl = new URL(input.json().url)
  assert.equal(inputUrl.protocol, 'https:')
  assert.equal(inputUrl.hostname, 'storage.example.test')
  assert.ok(inputUrl.searchParams.get('X-Amz-Signature'))
  assert.match(inputUrl.searchParams.get('X-Amz-SignedHeaders')!, /if-match/)
  assert.equal((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease: 'wrong-lease' })).status, 409)
  assert.equal((await call('PUT', `/jobs/${JOB_ID}/output/frame.webp`, { token: TOKEN, lease, raw: 'media' })).status, 404)
  assert.equal((await call('POST', `/jobs/${JOB_ID}/output/frame.webp`, { token: TOKEN, lease, raw: 'media' })).status, 400)
  assert.equal((await call('POST', `/jobs/${JOB_ID}/output/%2e%2e%2foutside`, { token: TOKEN, lease, body: { action: 'sign', bytes: 3, digest } })).status, 400)
  const signed = await ticket(lease, 'frame.webp', 3)
  assert.equal(signed.status, 200)
  const signedUrl = new URL(signed.json().url)
  assert.equal(signedUrl.protocol, 'https:')
  assert.equal(signedUrl.hostname, 'storage.example.test')
  assert.ok(signedUrl.searchParams.get('X-Amz-Signature'))
  assert.equal((await ticket(lease, 'frame.webp', 3, 'ack')).status, 204)
  const receipt = JSON.parse(await readFile(join(root, 'processing-v2', JOB_ID, 'output', 'frame.webp'), 'utf8'))
  assert.equal(receipt.bytes, 3)
  assert.equal(receipt.digest, digest)
  assert.equal(receipt.mime, 'image/webp')
  assert.equal(receipt.key, `.9drive-private/processing/${JOB_ID}/frame.webp/${digest}`)
  const completed = await call('POST', `/jobs/${JOB_ID}/complete`, { token: TOKEN, lease, body: { result: { image: 'frame.webp' } } })
  assert.equal(completed.status, 200)
  assert.equal(jobs.get(JOB_ID)?.status, 'completed')
  assert.equal((await call('POST', `/jobs/${JOB_ID}/renew`, { token: TOKEN, lease, body: { progressPercent: 50 } })).status, 409)
})


test('acknowledgements reject failed HEAD, source revocation and lease loss without writing a receipt', async () => {
  assert.equal((await heartbeat()).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  const receipt = join(root, 'processing-v2', JOB_ID, 'output', 'frame.webp')
  headSizeOffset = 1
  assert.notEqual((await ticket(lease, 'frame.webp', 3, 'ack')).status, 204)
  await assert.rejects(readFile(receipt), { code: 'ENOENT' })
  headSizeOffset = 0
  const oldFile = sourceFile
  onHead = () => { sourceFile = { ...sourceFile, providerFileId: 'replaced' } }
  assert.notEqual((await ticket(lease, 'frame.webp', 3, 'ack')).status, 204)
  await assert.rejects(readFile(receipt), { code: 'ENOENT' })
  sourceFile = oldFile
  onHead = () => { jobs.get(JOB_ID)!.status = 'cancelled' }
  assert.notEqual((await ticket(lease, 'frame.webp', 3, 'ack')).status, 204)
  await assert.rejects(readFile(receipt), { code: 'ENOENT' })
})

test('AI output signing fails if its producer is revoked during presigning', async () => {
  const { env } = await import('../src/config/env.js')
  const { registerPreviewCheck, discardPreviewCheck } = await import('../src/modules/workers/processing-source.js')
  const previous = env.AI_ENABLED
  const originalConfig = prisma.s3StorageConfig.findFirstOrThrow
  env.AI_ENABLED = true
  Object.assign(jobs.get(JOB_ID)!, { task: 'ai.preview', params: {}, inputBytes: 5n })
  currentWorker.processingGrants = ['ai.preview']
  registerPreviewCheck(JOB_ID, async () => {})
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async (...args: unknown[]) => {
    discardPreviewCheck(JOB_ID)
    return await Reflect.apply(originalConfig, prisma.s3StorageConfig, args)
  })
  try {
    assert.equal((await heartbeat({ tasks: ['ai.preview'] })).status, 200)
    const lease = (await claim()).json().job.leaseToken as string
    assert.notEqual((await ticket(lease, 'frame.webp', 3)).status, 200)
  } finally {
    env.AI_ENABLED = previous
    discardPreviewCheck(JOB_ID)
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', originalConfig)
  }
})

test('video receipts support more than 64 files and enforce file and total byte ceilings', async () => {
  const job = jobs.get(JOB_ID)!
  job.task = 'video.rendition'
  currentWorker.processingGrants = ['video.rendition']
  currentWorker.processingTasks = ['video.rendition']
  process.env.VIDEO_OUTPUT_FILE_BYTES = '3'
  process.env.VIDEO_OUTPUT_TOTAL_BYTES = '72'
  try {
    assert.equal((await heartbeat({ tasks: ['video.rendition'] })).status, 200)
    const lease = (await claim()).json().job.leaseToken as string
    const names = ['master.m3u8', '720p-playlist.m3u8', '720p-init.mp4',
      ...Array.from({ length: 67 }, (_, index) => `720p-segment-${String(index).padStart(4, '0')}.m4s`)]
    for (const name of names) {
      const result = await ticket(lease, name, 1, 'ack')
      assert.equal(result.status, 204, `receipt ${name}`)
    }
    const { validateVideoResult } = await import('../src/modules/renditions/remote-artifacts.js')
    const verified = await validateVideoResult({ directory: join(root, 'processing-v2', JOB_ID, 'output'),
      result: { state: 'ready', hls: 'master.m3u8' }, maxBytes: 72, signal: new AbortController().signal })
    assert.equal(verified.rendered.hls, 'master.m3u8')
    assert.equal(verified.names.length, 70)
    assert.equal((await ticket(lease, 'large.mp4', 4)).status, 413)
    assert.equal((await ticket(lease, 'last.m4s', 2, 'ack')).status, 204)
    assert.equal((await ticket(lease, 'last.m4s', 2, 'ack')).status, 204)
    assert.equal((await ticket(lease, 'extra.m4s', 1)).status, 413)
    assert.equal((await ticket(lease, 'last.m4s', 1, 'ack')).status, 204)
    assert.equal((await ticket(lease, 'extra.m4s', 1, 'ack')).status, 204)
  } finally {
    delete process.env.VIDEO_OUTPUT_FILE_BYTES
    delete process.env.VIDEO_OUTPUT_TOTAL_BYTES
  }
})

test('video receipts import legacy files once and recover interrupted acknowledgements', async () => {
  const job = jobs.get(JOB_ID)!
  job.task = 'video.rendition'
  currentWorker.processingGrants = ['video.rendition']
  process.env.VIDEO_OUTPUT_TOTAL_BYTES = '4'
  onTestFinished(() => { delete process.env.VIDEO_OUTPUT_TOTAL_BYTES })
  const workspace = join(root, 'processing-v2', JOB_ID)
  const output = join(workspace, 'output')
  const pending = join(workspace, '.output-pending.json')
  const receipt = { key: 'fixture', bytes: 2, digest, mime: 'video/iso.segment' }
  const scans = spyOn(filesystem, 'opendir')
  onTestFinished(() => scans.mockRestore())
  await writeFile(join(output, 'legacy.m4s'), JSON.stringify(receipt))
  assert.equal((await heartbeat({ tasks: ['video.rendition'] })).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  assert.equal((await ticket(lease, 'new.m4s', 3)).status, 413)

  // A crash after persisting the intent but before writing either receipt or totals.
  const intent = { name: 'new.m4s', receipt, totals: { bytes: 4, files: 2 } }
  await writeFile(pending, JSON.stringify(intent))
  assert.equal((await ticket(lease, 'extra.m4s', 1)).status, 413)
  assert.deepEqual(JSON.parse(await readFile(join(output, intent.name), 'utf8')), receipt)
  await assert.rejects(readFile(pending), { code: 'ENOENT' })

  // A crash after writing receipt and totals but before removing the intent.
  await writeFile(pending, JSON.stringify(intent))
  assert.equal((await ticket(lease, 'new.m4s', 2)).status, 200)
  assert.equal((await ticket(lease, 'extra.m4s', 1)).status, 413)
  assert.deepEqual(JSON.parse(await readFile(join(workspace, '.output-totals.json'), 'utf8')), intent.totals)
  assert.equal(scans.mock.calls.length, 1)
})

test('non-video output retains the 64-receipt limit and rejects malformed receipt files', async () => {
  assert.equal((await heartbeat()).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  const output = join(root, 'processing-v2', JOB_ID, 'output')
  const receipt = JSON.stringify({ key: 'fixture', bytes: 1, digest, mime: 'image/webp' })
  for (let index = 0; index < 64; index++) await writeFile(join(output, `file-${index}`), receipt)
  assert.equal((await ticket(lease, 'extra.webp', 1)).status, 413)
  await rm(join(output, 'file-0'))
  await writeFile(join(output, 'bad'), 'legacy raw bytes')
  assert.equal((await ticket(lease, 'extra.webp', 1)).status, 413)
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


test('AI range preview requires worker capability, live producer and signed range tickets', async () => {
  const { env } = await import('../src/config/env.js')
  const { registerRange, discardRange } = await import('../src/modules/workers/processing-range.js')
  const { registerPreviewCheck, discardPreviewCheck } = await import('../src/modules/workers/processing-source.js')
  const previous = env.AI_ENABLED
  env.AI_ENABLED = true
  onTestFinished(() => { env.AI_ENABLED = previous; discardRange(JOB_ID); discardPreviewCheck(JOB_ID) })
  const size = 10 * 1024 ** 3
  sourceFile = { ...fileForInput(BigInt(size)), mimeType: 'video/mp4' }
  await writeSource()
  Object.assign(jobs.get(JOB_ID)!, { task: 'ai.preview', params: { inputMode: 'range', sizeBytes: size }, inputBytes: BigInt(size) })
  currentWorker.processingGrants = ['ai.preview']
  let checks = 0, previews = 0
  registerRange(JOB_ID, { size, signal: new AbortController().signal, check: async () => { checks++ } })
  registerPreviewCheck(JOB_ID, async () => { previews++ })
  assert.equal((await heartbeat({ tasks: ['ai.preview'] })).status, 200)
  assert.equal((await claim()).json().job, null)
  const capabilities = { tasks: [{ task: 'ai.preview', rangeInput: true, maxInputBytes: '8388608' }] }
  assert.equal((await heartbeat({ tasks: ['ai.preview'], capabilities })).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  assert.equal((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease })).status, 416)
  assert.equal((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease: 'wrong', range: `bytes=${size - 4}-${size - 1}` })).status, 409)
  const response = await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease, range: `bytes=${size - 4}-${size - 1}` })
  assert.equal(response.status, 200)
  const url = new URL(response.json().url)
  assert.equal(url.protocol, 'https:')
  assert.match(url.searchParams.get('X-Amz-SignedHeaders')!, /range/)
  assert.match(url.searchParams.get('X-Amz-SignedHeaders')!, /if-match/)
  assert.ok(checks >= 1 && previews >= 2)
  discardPreviewCheck(JOB_ID)
  assert.notEqual((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease, range: `bytes=0-3` })).status, 200)
  registerPreviewCheck(JOB_ID, async () => {})
  discardRange(JOB_ID)
  assert.equal((await call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease, range: `bytes=0-3` })).status, 416)
})

test('revoked source access prevents new direct range tickets', async () => {
  const { env } = await import('../src/config/env.js')
  const { registerRange, discardRange } = await import('../src/modules/workers/processing-range.js')
  const { registerPreviewCheck, discardPreviewCheck } = await import('../src/modules/workers/processing-source.js')
  const previous = env.AI_ENABLED
  env.AI_ENABLED = true
  onTestFinished(() => {
    env.AI_ENABLED = previous
    discardRange(JOB_ID); discardPreviewCheck(JOB_ID)
  })
  sourceFile = { ...fileForInput(4n), mimeType: 'video/mp4' }
  await writeSource()
  Object.assign(jobs.get(JOB_ID)!, { task: 'ai.preview', params: { inputMode: 'range', sizeBytes: 4 }, inputBytes: 4n })
  currentWorker.processingGrants = ['ai.preview']
  registerRange(JOB_ID, { size: 4, signal: new AbortController().signal, check: async () => {} })
  registerPreviewCheck(JOB_ID, async () => {})
  const capabilities = { tasks: [{ task: 'ai.preview', rangeInput: true, maxInputBytes: '8388608' }] }
  assert.equal((await heartbeat({ tasks: ['ai.preview'], capabilities })).status, 200)
  const lease = (await claim()).json().job.leaseToken as string
  const get = () => call('GET', `/jobs/${JOB_ID}/input`, { token: TOKEN, lease, range: 'bytes=0-3' })
  assert.equal((await get()).status, 200)
  sourceFile = { ...sourceFile, providerFileId: 'replacement' }
  assert.notEqual((await get()).status, 200)
})
