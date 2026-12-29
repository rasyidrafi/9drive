import { afterAll, beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { responseCode } from './response-code.js'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { catalogFixture } from './ai/profile-management-catalog-fixture.js'

const MEDIA_TOKEN = `${'A'.repeat(42)}A`
const COMPRESSION_TOKEN = `${'B'.repeat(42)}A`

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  AI_ENABLED: 'true',
  AI_REDIS_HOST: '',
  AI_PROFILES: '[]',
  AI_VECTOR_ENABLED: 'false',
  MEDIA_WORKER_TOKEN: MEDIA_TOKEN,
  COMPRESSION_WORKER_TOKEN: COMPRESSION_TOKEN,
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { app, initializeExtensions } = require('../src/app.js') as typeof import('../src/app.js')
const { issueToken, tokenHash } = require('../src/modules/ai/worker-auth.js') as typeof import('../src/modules/ai/worker-auth.js')
const { tasks: aiTasks } = require('../src/modules/ai/tasks.js') as typeof import('../src/modules/ai/tasks.js')

const session = issueToken()
let server: Server
let base: string
let heartbeatUpdate: { data: { aiResources: unknown } } | undefined

beforeAll(async () => {
  const catalog = catalogFixture()
  const savedTransaction = prisma.$transaction
  Reflect.set(prisma, '$transaction', async (run: (db: typeof catalog) => Promise<unknown>) => run(catalog))
  try {
    await initializeExtensions()
  } finally {
    Reflect.set(prisma, '$transaction', savedTransaction)
  }

  const now = new Date()
  const worker = {
    id: 'worker-ai',
    userId: 'owner-ai',
    name: 'AI worker',
    status: 'active',
    grants: [{ task: 'image.ocr', modelId: 'local/ocr', modelRevision: 'v1' }],
    maxConcurrency: 1,
    compressionGrants: null,
    compressionTasks: null,
    compressionHeartbeatAt: null,
    compressionCooldownUntil: null,
    mediaCapacity: null,
    mediaCooldownUntil: null,
    mediaFailures: 0,
    mediaFormats: null,
    mediaHeartbeatAt: null,
    mediaOnlineSince: null,
    managedKey: null,
    cloudConfig: null,
    cloudLastRun: null,
    cloudError: null,
    enrollmentHash: null,
    enrollmentExpiresAt: null,
    credentialHash: null,
    sessionHash: tokenHash(session),
    sessionExpiresAt: new Date(now.getTime() + 60_000),
    lastSeenAt: null,
    createdAt: now,
    updatedAt: now,
    user: { status: 'active', role: 'admin' },
  }
  Reflect.set(prisma.registeredWorker, 'findFirst', async () => worker)
  Reflect.set(prisma.registeredWorker, 'updateMany', async (args: { data: { aiResources: unknown } }) => { heartbeatUpdate = args; return { count: 1 } })
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
})

test('optional AI mounts under v2 and discovery reports its tasks', async () => {
  const response = await fetch(`${base}/worker/v2/tasks`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const text = await response.text()
  assert.equal(text.includes(session), false)
  assert.equal(text.includes(MEDIA_TOKEN), false)
  assert.equal(text.includes(COMPRESSION_TOKEN), false)
  const discovery = JSON.parse(text)
  assert.equal(discovery.protocolVersion, 2)
  assert.equal(discovery.namespaces.ai.aiSchemaVersion, 4)
  assert.equal(discovery.namespaces.ai.available, true)
  assert.equal(discovery.namespaces.ai.optional, true)
  assert.deepEqual(
    discovery.tasks.filter((entry: { namespace: string }) => entry.namespace === 'ai'),
    [...aiTasks].map(task => ({ task, namespace: 'ai' })),
  )
  assert.deepEqual(
    discovery.tasks
      .filter((entry: { namespace: string }) => entry.namespace === 'media')
      .map((entry: { task: string }) => entry.task),
    ['image.thumbnail', 'video.thumbnail'],
  )
})

test('v2 AI routes reject v1 and isolate session auth across worker planes', async () => {
  const registerV2 = await fetch(`${base}/worker/v2/ai/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(registerV2.status, 400)
  assert.equal(await responseCode(registerV2), 'INVALID_WORKER_REGISTRATION')
  assert.match(registerV2.headers.get('cache-control') ?? '', /no-store/)

  const registerV1 = await fetch(`${base}/worker/v1/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(registerV1.status, 404)

  const heartbeat = await fetch(`${base}/worker/v2/ai/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, aiSchemaVersion: 4, capabilities: { resources: { cpuPercent: 31, memoryBytes: 123, memoryLimitBytes: 456 } } }),
  })
  assert.equal(heartbeat.status, 200)
  assert.deepEqual(await heartbeat.json(), { status: 'active' })
  assert.match(heartbeat.headers.get('cache-control') ?? '', /no-store/)
  assert.deepEqual(heartbeatUpdate?.data.aiResources, { cpuPercent: 31, memoryBytes: 123, memoryLimitBytes: 456 })

  const invalidHeartbeat = await fetch(`${base}/worker/v2/ai/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, aiSchemaVersion: 4, capabilities: { resources: { cpuPercent: 101 } } }),
  })
  assert.equal(invalidHeartbeat.status, 400)

  const noResources = await fetch(`${base}/worker/v2/ai/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, aiSchemaVersion: 4, capabilities: {} }),
  })
  assert.equal(noResources.status, 200)
  assert.notDeepEqual(heartbeatUpdate?.data.aiResources, { cpuPercent: 31, memoryBytes: 123, memoryLimitBytes: 456 })

  const heartbeatV1 = await fetch(`${base}/worker/v1/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}` },
  })
  assert.equal(heartbeatV1.status, 404)

  const aiOnMedia = await fetch(`${base}/worker/v2/media/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 1, formats: ['image/png'] } }),
  })
  assert.equal(aiOnMedia.status, 401)
  assert.equal(await responseCode(aiOnMedia), 'MEDIA_AUTH_INVALID')

  const aiOnCompression = await fetch(`${base}/worker/v2/compression/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 1, tasks: ['image.compress'] } }),
  })
  assert.equal(aiOnCompression.status, 401)
  assert.equal(await responseCode(aiOnCompression), 'COMPRESSION_AUTH')

  const mediaOnAi = await fetch(`${base}/worker/v2/ai/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${MEDIA_TOKEN}` },
  })
  assert.equal(mediaOnAi.status, 401)
  assert.equal(await responseCode(mediaOnAi), 'WORKER_AUTH_INVALID')

  const compressionOnAi = await fetch(`${base}/worker/v2/ai/heartbeat`, {
    method: 'POST',
    headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${COMPRESSION_TOKEN}` },
  })
  assert.equal(compressionOnAi.status, 401)
  assert.equal(await responseCode(compressionOnAi), 'WORKER_AUTH_INVALID')
})
