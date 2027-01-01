import { afterAll, beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { responseCode } from './response-code.js'
import { once } from 'node:events'
import type { Server } from 'node:http'

const MEDIA_TOKEN = 'media-worker-token-'.repeat(2)
const COMPRESSION_TOKEN = 'compression-worker-token-'.repeat(2)

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  AI_ENABLED: 'false',
  MEDIA_WORKER_TOKEN: MEDIA_TOKEN,
  COMPRESSION_WORKER_TOKEN: COMPRESSION_TOKEN,
  TRUSTED_COMPRESSION_WORKER_ID: 'compression-worker-1',
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { app } = require('../src/app.js') as typeof import('../src/app.js')
const { leaseDigest } = require('../src/modules/media/types.js') as typeof import('../src/modules/media/types.js')
const { tokenHash } = require('../src/modules/workers/runtime.js') as typeof import('../src/modules/workers/runtime.js')

let server: Server
let base: string

beforeAll(async () => {
  // WHY: Env-token builtin auth was removed; workers authenticate only as registered credentials.
  const mediaHash = leaseDigest(MEDIA_TOKEN)
  const compressionHash = tokenHash(COMPRESSION_TOKEN)
  const mediaWorker = {
    id: 'media-worker-1', userId: 'owner-1', status: 'active', managedKey: null,
    grants: [{ task: 'image.thumbnail' }, { task: 'video.thumbnail' }],
    compressionGrants: [], credentialHash: mediaHash,
    mediaHeartbeatAt: null, mediaOnlineSince: null, user: { status: 'active' },
  }
  const compressionWorker = {
    id: 'compression-worker-1', userId: 'owner-1', status: 'active', managedKey: null,
    grants: [], compressionGrants: ['image.compress', 'video.compress'],
    credentialHash: compressionHash,
    mediaHeartbeatAt: null, mediaOnlineSince: null, user: { status: 'active' },
  }
  const findFirst = async (args: { where?: { credentialHash?: string; id?: string } }) => {
    if (args?.where?.credentialHash === mediaHash || args?.where?.id === mediaWorker.id) return mediaWorker
    if (args?.where?.credentialHash === compressionHash || args?.where?.id === compressionWorker.id) return compressionWorker
    return null
  }
  Reflect.set(prisma.registeredWorker, 'findFirst', findFirst)
  const tx = {
    $queryRaw: async () => [{ id: compressionWorker.id }],
    registeredWorker: {
      findFirst,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
  }
  Reflect.set(prisma, '$transaction', async (run: (txClient: typeof tx) => Promise<unknown>) => run(tx))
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

function mediaHeartbeat(prefix: string, token: string) {
  return fetch(`${base}${prefix}/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 1, formats: ['image/png'] } }),
  })
}

function compressionHeartbeat(prefix: string, token: string) {
  return fetch(`${base}${prefix}/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 1, tasks: ['image.compress'] } }),
  })
}

test('worker v2 discovery lists available tasks and keeps disabled AI isolated', async () => {
  const response = await fetch(`${base}/worker/v2/tasks`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const text = await response.text()
  assert.equal(text.includes(MEDIA_TOKEN), false)
  assert.equal(text.includes(COMPRESSION_TOKEN), false)
  const discovery = JSON.parse(text)
  assert.equal(discovery.protocolVersion, 2)
  assert.equal('compatibility' in discovery, false)
  for (const namespace of Object.values(discovery.namespaces) as Array<Record<string, unknown>>) {
    assert.equal('legacyMount' in namespace, false)
    assert.equal(namespace.leaseHeader, 'X-Worker-Lease')
  }
  assert.equal(discovery.namespaces.media.available, true)
  assert.equal(discovery.namespaces.compression.available, true)
  assert.equal(discovery.namespaces.ai.available, false)
  assert.equal(discovery.namespaces.ai.optional, true)
  assert.equal(discovery.namespaces.ai.aiSchemaVersion, 4)
  for (const family of ['media', 'compression', 'processing']) {
    assert.equal('aiSchemaVersion' in discovery.namespaces[family], false)
  }
  assert.equal(discovery.namespaces.media.auth, 'media-worker-bearer')
  assert.equal(discovery.namespaces.compression.auth, 'compression-worker-bearer')
  assert.equal(discovery.namespaces.ai.auth, 'ai-worker-session')
  assert.deepEqual(discovery.tasks, [
    { task: 'image.thumbnail', namespace: 'media' },
    { task: 'video.thumbnail', namespace: 'media' },
    { task: 'image.compress', namespace: 'compression' },
    { task: 'video.compress', namespace: 'compression' },
    { task: 'image.rendition', namespace: 'processing' },
    { task: 'video.rendition', namespace: 'processing' },
    { task: 'video.frame', namespace: 'processing' },
  ])

  const root = await fetch(`${base}/worker/v2`)
  assert.equal(root.status, 200)
  assert.deepEqual(await root.json(), discovery)

  const missing = await fetch(`${base}/worker/v2/missing`)
  assert.equal(missing.status, 404)
  assert.equal(await responseCode(missing), 'NOT_FOUND')

  const disabledAi = await fetch(`${base}/worker/v2/ai/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  })
  assert.equal(disabledAi.status, 404)
  assert.equal((await fetch(`${base}/worker/v2/ai/heartbeat`)).status, 404)
  assert.equal((await fetch(`${base}/worker/v1/register`, { method: 'POST' })).status, 404)
  assert.deepEqual(
    Object.keys(require.cache).filter(path => /\/(modules\/ai|node_modules\/(bullmq|ioredis))\//.test(path)),
    [],
  )
})

test('v2 media and compression reject old mounts and do not cross credentials', async () => {
  const mediaV2 = await mediaHeartbeat('/worker/v2/media', MEDIA_TOKEN)
  assert.equal(mediaV2.status, 204)
  assert.equal(mediaV2.headers.get('cache-control'), 'private, no-store')
  assert.equal(mediaV2.headers.get('x-content-type-options'), 'nosniff')

  const compressionV2 = await compressionHeartbeat('/worker/v2/compression', COMPRESSION_TOKEN)
  assert.equal(compressionV2.status, 200)
  assert.deepEqual(await compressionV2.json(), {})

  assert.equal((await mediaHeartbeat('/media-worker/v1', MEDIA_TOKEN)).status, 404)
  assert.equal((await compressionHeartbeat('/compression-worker/v1', COMPRESSION_TOKEN)).status, 404)

  for (const [family, token, body] of [
    ['media', MEDIA_TOKEN, { capacity: 1, formats: ['image/png'] }],
    ['compression', COMPRESSION_TOKEN, { capacity: 1, tasks: ['image.compress'] }],
  ] as const) {
    const legacy = await fetch(`${base}/worker/v2/${family}/heartbeat`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(legacy.status, 400)
    const oldClaim = await fetch(`${base}/worker/v2/${family}/jobs/claim`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}',
    })
    assert.equal(oldClaim.status, 404)
  }

  const mediaOnCompression = await compressionHeartbeat('/worker/v2/compression', MEDIA_TOKEN)
  assert.equal(mediaOnCompression.status, 401)
  assert.equal(await responseCode(mediaOnCompression), 'COMPRESSION_AUTH')

  const compressionOnMedia = await mediaHeartbeat('/worker/v2/media', COMPRESSION_TOKEN)
  assert.equal(compressionOnMedia.status, 401)
  assert.equal(compressionOnMedia.headers.get('www-authenticate'), 'Bearer')
  assert.equal(await responseCode(compressionOnMedia), 'MEDIA_AUTH_INVALID')

  const missingAuth = await fetch(`${base}/worker/v2/media/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(missingAuth.status, 401)
  assert.equal(await responseCode(missingAuth), 'MEDIA_AUTH_INVALID')
})

test('common v2 lifecycle accepts versioned capabilities and requires authentication', async () => {
  const response = await fetch(`${base}/worker/v2/compression/heartbeat`, {
    method: 'POST', headers: { Authorization: `Bearer ${COMPRESSION_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 1, tasks: ['image.compress'] } }),
  })
  assert.equal(response.status, 200)
  const id = crypto.randomUUID()
  for (const action of ['cancel', 'retry']) {
    for (const family of ['media', 'compression', 'processing']) {
      const unauthenticated = await fetch(`${base}/worker/v2/${family}/jobs/${id}/${action}`, { method: 'POST' })
      assert.equal(unauthenticated.status, 401)
    }
  }
})
