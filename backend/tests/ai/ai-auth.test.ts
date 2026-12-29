import { afterAll, mock, spyOn, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { request, type Server } from 'node:http'
import type { RegisteredWorker } from '@prisma/client'
import express from 'express'
import type { AuthRequest } from '../../src/middleware/auth.middleware.js'
import { enrollmentGrantsSchema } from '../../src/modules/ai/enrollment.js'
import { loadProfileCatalog, profiles } from '../../src/modules/ai/profile-catalog.js'
import { localWorkerKey } from '../../src/modules/ai/routing.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), AI_PROFILES: '[]',
})

const { prisma } = await import('../../src/config/prisma.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js') as typeof import('../../src/middleware/error.middleware.js')
const { authenticatedWorker, issueToken, requireWorker, tokenHash, workerAuthRouter } = require('../../src/modules/ai/worker-auth.js') as typeof import('../../src/modules/ai/worker-auth.js')
const statusWrites: unknown[] = []
const admin = await import('../../src/modules/ai/admin-service.js')
beforeAll(() => {
  spyOn(admin, 'setWorkerStatus').mockImplementation(async input => {
    statusWrites.push(input)
    return undefined as unknown as Awaited<ReturnType<typeof admin.setWorkerStatus>>
  })
})
afterAll(() => { mock.restore() })
const { builtinRouter } = require('../../src/modules/ai/builtins.routes.js') as typeof import('../../src/modules/ai/builtins.routes.js')

type Owner = { status: string; role: string }
type Where = Partial<Pick<RegisteredWorker, 'id' | 'userId' | 'status' | 'enrollmentHash' | 'credentialHash' | 'sessionHash'>> & {
  user?: Owner
  processingGrants?: unknown
  compressionGrants?: unknown
  enrollmentExpiresAt?: { gt: Date }
  sessionExpiresAt?: { gt: Date }
}

let server: Server
let port: number
let worker: RegisteredWorker
let owner: Owner
let enrollmentToken: string
let readCount: number
let afterRead: (() => void | Promise<void>) | undefined

beforeAll(loadProfileCatalog)

function matches({ user, enrollmentExpiresAt, sessionExpiresAt, processingGrants, compressionGrants, ...scalars }: Where) {
  // Match MySQL's usual case-insensitive collation so the model casing check
  // cannot accidentally be delegated to Prisma string equality.
  const same = (a: string | null, b: string | null) => a?.toLowerCase() === b?.toLowerCase()
  for (const key of Object.keys(scalars) as Array<keyof typeof scalars>) {
    if (!same(worker[key], scalars[key]!)) return false
  }
  return (!user || (same(user.status, owner.status) && same(user.role, owner.role)))
    && (!processingGrants || worker.processingGrants == null)
    && (!compressionGrants || worker.compressionGrants == null)
    && (!enrollmentExpiresAt || (worker.enrollmentExpiresAt !== null && worker.enrollmentExpiresAt > enrollmentExpiresAt.gt))
    && (!sessionExpiresAt || (worker.sessionExpiresAt !== null && worker.sessionExpiresAt > sessionExpiresAt.gt))
}

beforeAll(async () => {
  Reflect.set(prisma.registeredWorker, 'findFirst', async ({ where }: { where: Where }) => {
    ++readCount
    const snapshot = matches(where) ? { ...worker, user: { ...owner } } : null
    await afterRead?.()
    return snapshot
  })
  Reflect.set(prisma.registeredWorker, 'updateMany', async ({ where, data }: { where: Where; data: Partial<RegisteredWorker> }) => {
    if (!matches(where)) return { count: 0 }
    Object.assign(worker, data)
    return { count: 1 }
  })

  const app = express()
  app.use(express.json())
  app.use('/worker/v2/ai', workerAuthRouter)
  app.post('/worker/v2/ai/jobs/probe', requireWorker, (req, res) => {
    const current = authenticatedWorker(req)
    res.json({ workerId: current.id, userId: current.userId })
  })
  app.post('/worker/v2/ai/jobs/no-middleware', (req, res) => {
    res.json({ workerId: authenticatedWorker(req).id })
  })
  app.use('/builtins-probe', (req: AuthRequest, _res, next) => {
    req.user = { id: 'owner', sessionId: 'test' }
    next()
  }, builtinRouter)
  app.use(errorMiddleware)
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', (error) => error ? reject(error) : resolve())
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  port = address.port
})

afterAll(() => new Promise<void>((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve())
}))

const grant = { task: 'image.classification', modelId: 'Image/Test', modelRevision: 'V1.Release' }

beforeEach(() => {
  const now = new Date()
  owner = { status: 'active', role: 'admin' }
  enrollmentToken = issueToken()
  worker = {
    id: 'worker', userId: 'owner', name: 'Classification worker', status: 'pending',
    grants: [grant], maxConcurrency: 1,
    mediaResources: null, aiResources: null, compressionResources: null, compressionCapabilities: null,
    processingGrants: null, processingTasks: null, processingHeartbeatAt: null, processingConcurrency: 1,
    processingResources: null, processingCapabilities: null,
    compressionGrants: null, compressionTasks: null, compressionConcurrency: 1, compressionHeartbeatAt: null, compressionCooldownUntil: null,
    mediaCapacity: 1, mediaCooldownUntil: null, mediaFailures: 0, mediaFormats: null, mediaHeartbeatAt: null, mediaOnlineSince: null,
    managedKey: null, cloudConfig: null, cloudLastRun: null, cloudError: null,
    enrollmentHash: tokenHash(enrollmentToken), enrollmentExpiresAt: new Date(now.getTime() + 60_000),
    credentialHash: null, sessionHash: null, sessionExpiresAt: null, lastSeenAt: null,
    createdAt: now, updatedAt: now,
  }
  readCount = 0
  afterRead = undefined
})

function call(path: string, options: { json?: object; authorization?: string | string[]; schema?: string } = {}) {
  if (path === '/heartbeat' && options.json === undefined) options = { ...options, json: { protocolVersion: 2, aiSchemaVersion: 4, capabilities: {} } }
  return new Promise<{ status: number; body: Record<string, string>; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path: `/worker/v2/ai${path}`, method: 'POST', agent: false,
      headers: {
        ...(options.schema !== '' && { 'X-AI-Schema-Version': options.schema ?? '4' }),
        ...(options.json && { 'Content-Type': 'application/json' }),
        ...(options.authorization && { Authorization: options.authorization }),
      },
    }, (res) => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', (chunk) => { text += chunk })
      res.on('error', reject)
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(text), headers: res.headers }) }
        catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(options.json && JSON.stringify(options.json))
  })
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const register = (overrides = {}) => call('/register', { json: {
  enrollmentToken, protocolVersion: 2, aiSchemaVersion: 4, grants: [grant], ...overrides,
} })

async function enroll() {
  const response = await register()
  assert.equal(response.status, 201)
  return response.body.credential
}

function synchronizeTwoReads() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let remaining = 2
  afterRead = async () => {
    if (--remaining === 0) { afterRead = undefined; release() }
    await gate
  }
}

test('worker tokens are random canonical 32-byte values and stored as SHA-256 hex only', () => {
  const raw = issueToken()
  assert.notEqual(raw, issueToken())
  const bytes = Buffer.from(raw, 'base64url')
  assert.equal(bytes.length, 32)
  assert.equal(raw, bytes.toString('base64url'))
  assert.equal(tokenHash(raw), createHash('sha256').update(raw).digest('hex'))
})

test('worker lookups fail closed if a route omits the session middleware', async () => {
  const response = await call('/jobs/no-middleware', bearer(issueToken()))
  assert.equal(response.status, 401)
  assert.equal(response.body.code, 'WORKER_AUTH_INVALID')
  assert.equal(readCount, 0)
})

test('case-insensitive database matches do not authenticate a nonmatching stored hash', async () => {
  worker.enrollmentHash = tokenHash(enrollmentToken).toUpperCase()
  assert.equal((await register()).status, 401)
  worker.enrollmentHash = tokenHash(enrollmentToken)

  const credential = await enroll()
  worker.credentialHash = tokenHash(credential).toUpperCase()
  assert.equal((await call('/session', bearer(credential))).status, 401)
  worker.credentialHash = tokenHash(credential)

  const session = (await call('/session', bearer(credential))).body.accessToken
  worker.sessionHash = tokenHash(session).toUpperCase()
  assert.equal((await call('/jobs/probe', bearer(session))).status, 401)
})

test('processing credentials never enroll, exchange, or authorize an AI session', async () => {
  worker.processingGrants = ['ai.preview']
  assert.equal((await register()).status, 401)
  worker.processingGrants = null
  const credential = await enroll()
  worker.processingGrants = ['ai.preview']
  assert.equal((await call('/session', bearer(credential))).status, 401)
  worker.processingGrants = null
  const session = (await call('/session', bearer(credential))).body.accessToken
  worker.processingGrants = ['ai.preview']
  assert.equal((await call('/jobs/probe', bearer(session))).status, 401)
  worker.processingGrants = null
  afterRead = () => { worker.processingGrants = ['ai.preview']; afterRead = undefined }
  assert.equal((await call('/session', bearer(credential))).status, 401)
})

test('compression credentials never enroll, exchange, or authorize an AI session', async () => {
  worker.compressionGrants = ['image.compress']
  assert.equal((await register()).status, 401)
  worker.compressionGrants = null
  const credential = await enroll()
  worker.compressionGrants = ['image.compress']
  assert.equal((await call('/session', bearer(credential))).status, 401)
  worker.compressionGrants = null
  const session = (await call('/session', bearer(credential))).body.accessToken
  worker.compressionGrants = ['image.compress']
  assert.equal((await call('/jobs/probe', bearer(session))).status, 401)
  worker.compressionGrants = null
  afterRead = () => { worker.compressionGrants = ['image.compress']; afterRead = undefined }
  assert.equal((await call('/session', bearer(credential))).status, 401)
})

test('open enrollment accepts only unambiguous non-vector tasks', () => {
  const open = { task: 'image.ocr' }
  const concrete = { ...grant, task: open.task }
  assert.deepEqual(enrollmentGrantsSchema.parse([open]), [{ ...open, modelId: '', modelRevision: '' }])
  for (const grants of [
    [{ task: 'face.analysis' }], [{ task: 'image.embedding', modelId: '', modelRevision: '' }],
    [{ ...open, modelId: 'reader' }], [open, open], [concrete, open], [open, concrete],
  ]) assert.equal(enrollmentGrantsSchema.safeParse(grants).success, false)
})

test('task-only enrollment binds concrete worker models atomically without opening other tasks or vectors', async () => {
  const profile = profiles().find(row => row.task === 'image.embedding')
  assert.ok(profile)
  const { task, modelId, modelRevision } = profile
  const vector = { task, modelId, modelRevision }
  worker.grants = [{ task: grant.task, modelId: '', modelRevision: '' }, vector]
  for (const grants of [
    [grant, { ...vector, modelRevision: 'wrong' }],
    [{ ...grant, task: 'image.ocr' }, vector],
    [grant, { ...grant, modelId: 'second' }],
    [{ task: grant.task }, vector],
  ]) assert.equal((await register({ grants })).status, 400)
  assert.equal(worker.status, 'pending')
  const supplied = [vector, { ...grant, modelId: 'local/classifier' }]
  assert.equal((await register({ grants: supplied })).status, 201)
  assert.deepEqual(worker.grants, supplied)
  assert.equal((await register({ grants: [vector, grant] })).status, 401)
  assert.deepEqual(worker.grants, supplied)
})

test('matching an exact enrollment cannot authorize a vector profile outside the approved catalog', async () => {
  const unknown = { ...grant, task: 'face.analysis', modelId: 'unregistered/model' }
  worker.grants = [unknown]
  const response = await register({ grants: [unknown] })
  assert.equal(response.status, 400)
  assert.equal(response.body.code, 'WORKER_PROFILE_MISMATCH')
  assert.equal(worker.enrollmentHash, tokenHash(enrollmentToken))
  assert.equal(worker.credentialHash, null)
})

test('retired EdgeFace grants and old AI schemas cannot register or exchange credentials', async () => {
  const retired = { task: 'face.analysis', modelId: 'nine-drive/yunet-edgeface-s-gamma', modelRevision: 'yunet23mar-edgeface-s-gamma-v1' }
  assert.equal((await register({ grants: [retired] })).status, 400)
  assert.equal((await register({ aiSchemaVersion: 3 })).status, 400)
  const current = await register()
  assert.equal(current.status, 201)
  for (const schema of ['', '3']) {
    assert.equal((await call('/session', { ...bearer(current.body.credential), schema })).status, 401)
  }
})

test('one worker may enroll two approved Face models without conflating their grants', async () => {
  const face = profiles().find(row => row.task === 'face.analysis')
  assert.ok(face)
  const { id: _id, task, modelId, modelRevision, ...spec } = face
  const a = { task, modelId, modelRevision }
  const s = { ...a, modelId: 'fixture/face-s', modelRevision: 'test-only-revision-S' }
  process.env.AI_PROFILES = JSON.stringify([{
    ...spec, ...s, dimension: 256, adapter: 'external', releaseLock: null, peoplePolicy: null,
    video: false, maxFrames: 1, sampling: 'single-v1',
  }])
  onTestFinished(() => { process.env.AI_PROFILES = '[]' })
  worker.grants = [a, s]
  assert.equal((await register({ grants: [a] })).status, 400)
  assert.equal((await register({ grants: [a, { ...s, modelRevision: s.modelRevision.toLowerCase() }] })).status, 400)
  assert.equal((await register({ grants: [s, a] })).status, 201)
  assert.deepEqual(worker.grants, [s, a])
})

test('built-in controls target worker IDs, never every model of one task', async () => {
  const a = { task: 'face.analysis', modelId: 'test/face', modelRevision: 'A' } as const
  const s = { ...a, modelRevision: 'S' }
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']
  const rows = [a, s].map((face, index) => ({
    id: ids[index], userId: 'owner', grants: [face], managedKey: localWorkerKey(face), name: 'Face', status: 'paused', lastSeenAt: null,
  }))
  const cloud = { ...rows[0], id: '00000000-0000-4000-8000-000000000003', managedKey: 'cloud' }
  Reflect.set(prisma.registeredWorker, 'findMany', async ({ where }: { where: { userId: string; id?: string; managedKey: { startsWith?: string } } }) =>
    [...rows, cloud].filter(row => row.userId === where.userId && (where.id === undefined || row.id === where.id) &&
      (where.managedKey.startsWith === undefined || row.managedKey.startsWith(where.managedKey.startsWith))))
  const url = `http://127.0.0.1:${port}/builtins-probe`
  const listing = await fetch(url)
  assert.equal(listing.status, 200)
  const { local } = z.object({ local: z.array(z.object({ workerId: z.string() })) }).parse(await listing.json())
  assert.deepEqual(local.map(({ workerId }) => workerId), ids)
  const toggle = async (json: object) => {
    const result = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) })
    await result.arrayBuffer()
    return result.status
  }
  assert.equal(await toggle({ workerId: ids[1], enabled: true }), 204)
  assert.deepEqual(statusWrites.splice(0), [{ userId: 'owner', id: ids[1], status: 'active', managed: true }])
  assert.equal(await toggle({ task: 'face.analysis', enabled: false }), 400)
  assert.equal(await toggle({ workerId: cloud.id, enabled: false }), 400)
  assert.deepEqual(statusWrites, [])
  assert.equal(await toggle({ enabled: false }), 204)
  assert.deepEqual(statusWrites.splice(0), ids.map(id => ({ userId: 'owner', id, status: 'paused', managed: true })))
})

test('registration strictly validates the protocol, exact profile, and owner before consuming enrollment', async () => {
  for (const body of [
    { protocolVersion: 1 }, { protocolVersion: '1' }, { aiSchemaVersion: undefined },
    { aiSchemaVersion: 2 }, { aiSchemaVersion: '3' }, { grants: [] },
    { grants: [grant, grant] }, { grants: [{ ...grant, task: 'image.CLASSIFICATION' }] },
    { enrollmentToken: `${enrollmentToken}\n` }, { enrollmentToken: `${enrollmentToken}=` },
    { grants: [{ ...grant, modelId: `${grant.modelId}\n` }] }, { grants: [{ ...grant, modelRevision: '' }] }, { extra: enrollmentToken },
  ]) {
    const response = await register(body)
    assert.equal(response.status, 400)
    assert.equal(response.body.code, 'INVALID_WORKER_REGISTRATION')
    assert.match(String(response.headers['cache-control']), /no-store/)
  }
  assert.equal(readCount, 0)

  for (const value of [{ modelId: grant.modelId.toLowerCase() }, { modelRevision: grant.modelRevision.toLowerCase() }]) {
    const response = await register({ grants: [{ ...grant, ...value }] })
    assert.equal(response.status, 400)
    assert.equal(response.body.code, 'WORKER_PROFILE_MISMATCH')
  }
  assert.equal((await register({ enrollmentToken: issueToken() })).status, 401)
  owner.role = 'Admin'
  assert.equal((await register()).status, 401)
  owner.role = 'admin'
  owner.status = 'disabled'
  assert.equal((await register()).status, 401)
  owner.status = 'active'
  worker.status = 'revoked'
  assert.equal((await register()).status, 401)
  worker.status = 'pending'
  assert.equal(worker.enrollmentHash, tokenHash(enrollmentToken))
  assert.equal(worker.credentialHash, null)

  const response = await register()
  assert.equal(response.status, 201)
  assert.deepEqual(Object.keys(response.body).sort(), ['credential', 'workerId'])
  assert.equal(response.body.workerId, worker.id)
  assert.match(String(response.headers['cache-control']), /no-store/)
  assert.equal(worker.status, 'active')
  assert.equal(worker.enrollmentHash, null)
  assert.equal(worker.enrollmentExpiresAt, null)
  assert.equal(worker.credentialHash, tokenHash(response.body.credential))
  assert.equal((await register()).status, 401)
})

test('expired enrollment and an enrollment expiring between read and write are rejected', async () => {
  worker.enrollmentExpiresAt = new Date(0)
  assert.equal((await register()).status, 401)
  worker.enrollmentExpiresAt = new Date(Date.now() + 60_000)
  afterRead = () => { worker.enrollmentExpiresAt = new Date(0) }
  assert.equal((await register()).status, 401)
  assert.equal(worker.status, 'pending')
  assert.equal(worker.credentialHash, null)
})

test('two readers racing to consume one enrollment issue exactly one credential', async () => {
  synchronizeTwoReads()
  const responses = await Promise.all([register(), register()])
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 401])
  const credential = responses.find(({ status }) => status === 201)!.body.credential
  assert.equal(worker.credentialHash, tokenHash(credential))
})

test('session exchange rotates the only live session and heartbeat does not extend its lifetime', async () => {
  const credential = await enroll()
  const issuedAfter = Date.now()
  const first = await call('/session', bearer(credential))
  assert.equal(first.status, 200)
  assert.deepEqual(Object.keys(first.body).sort(), ['accessToken', 'expiresAt', 'workerId'])
  assert.equal(first.body.workerId, worker.id)
  assert.match(String(first.headers['cache-control']), /no-store/)
  assert.match(String(first.headers.vary), /\bAuthorization\b/)
  const expiresAt = Date.parse(first.body.expiresAt)
  assert.equal(new Date(expiresAt).toISOString(), first.body.expiresAt)
  assert(expiresAt >= issuedAfter + 15 * 60_000 && expiresAt <= Date.now() + 15 * 60_000)
  assert.equal(worker.sessionHash, tokenHash(first.body.accessToken))
  assert.equal((await call('/heartbeat', bearer(credential))).status, 401)
  assert.equal((await call('/session', bearer(first.body.accessToken))).status, 401)
  assert.equal(worker.lastSeenAt, null)
  const legacy = await call('/heartbeat', { ...bearer(first.body.accessToken), json: { protocolVersion: 2, capabilities: {} } })
  assert.equal(legacy.status, 400)
  assert.equal(worker.lastSeenAt, null)

  worker.lastSeenAt = new Date(0)
  const heartbeat = await call('/heartbeat', bearer(first.body.accessToken))
  assert.equal(heartbeat.status, 200)
  assert.deepEqual(heartbeat.body, { status: 'active' })
  for (const json of [{}, { protocolVersion: 1, aiSchemaVersion: 4, capabilities: {} },
    { protocolVersion: 2, capabilities: {} }, { protocolVersion: 2, aiSchemaVersion: 2, capabilities: {} },
    { protocolVersion: 2, aiSchemaVersion: 4, capabilities: { extra: true } }]) {
    assert.equal((await call('/heartbeat', { ...bearer(first.body.accessToken), json })).status, 400)
  }
  assert(worker.lastSeenAt.getTime() >= issuedAfter)
  assert.equal(worker.sessionExpiresAt?.getTime(), expiresAt)

  const second = await call('/session', bearer(credential))
  assert.equal(second.status, 200)
  assert.notEqual(second.body.accessToken, first.body.accessToken)
  assert.equal(worker.sessionHash, tokenHash(second.body.accessToken))
  assert.equal((await call('/heartbeat', bearer(first.body.accessToken))).status, 401)
  const job = await call('/jobs/probe', bearer(second.body.accessToken))
  assert.equal(job.status, 200)
  assert.deepEqual(job.body, { workerId: worker.id, userId: worker.userId })
})

test('simultaneous rotations cannot both overwrite the same session generation', async () => {
  const credential = await enroll()
  const original = await call('/session', bearer(credential))
  assert.equal(original.status, 200)
  synchronizeTwoReads()
  const responses = await Promise.all([call('/session', bearer(credential)), call('/session', bearer(credential))])
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401])
  const winner = responses.find(({ status }) => status === 200)!.body.accessToken
  assert.equal((await call('/heartbeat', bearer(winner))).status, 200)
  assert.equal((await call('/heartbeat', bearer(original.body.accessToken))).status, 401)
})

test('malformed, duplicate, and misplaced bearer values are rejected without lookups', async () => {
  const credential = await enroll()
  const originalReads = readCount
  const badTokens = [
    undefined, `Basic ${credential}`, `Bearer  ${credential}`, `Bearer\t${credential}`,
    `Bearer ${credential}=`, `Bearer ${credential.slice(0, -1)}B`, `Bearer ${credential},foo`,
    [`Bearer ${credential}`, `Bearer ${credential}`],
  ]
  for (const authorization of badTokens) {
    const response = await call('/session', { authorization })
    assert.equal(response.status, 401)
    assert.equal(response.headers['www-authenticate'], 'Bearer')
    assert.match(String(response.headers['cache-control']), /no-store/)
    assert.deepEqual(response.body, { code: 'WORKER_AUTH_INVALID', message: 'Worker authentication failed.' })
  }
  assert.equal((await call(`/session?token=${credential}`, { json: { credential } })).status, 401)
  assert.equal(readCount, originalReads)
  assert.equal((await call('/session', { authorization: `bearer ${credential}` })).status, 200)
})

test('worker and owner state, session revocation, and expiry are checked on each request', async () => {
  const credential = await enroll()
  const session = await call('/session', bearer(credential))
  const token = session.body.accessToken
  const checkDenied = async () => {
    assert.equal((await call('/session', bearer(credential))).status, 401)
    assert.equal((await call('/heartbeat', bearer(token))).status, 401)
    assert.equal((await call('/jobs/probe', bearer(token))).status, 401)
  }
  worker.status = 'paused'
  await checkDenied()
  worker.status = 'active'
  owner.role = 'user'
  await checkDenied()
  owner.role = 'admin'
  owner.status = 'disabled'
  await checkDenied()
  owner.status = 'active'
  worker.sessionExpiresAt = new Date(0)
  assert.equal((await call('/heartbeat', bearer(token))).status, 401)
  assert.equal((await call('/jobs/probe', bearer(token))).status, 401)
  worker.status = 'revoked'
  worker.credentialHash = null
  worker.sessionHash = null
  await checkDenied()
})

test('updates fail if authorization changes after the read', async () => {
  const credential = await enroll()
  const session = await call('/session', bearer(credential))
  const lastSeenAt = worker.lastSeenAt
  afterRead = () => { worker.sessionHash = tokenHash(issueToken()) }
  assert.equal((await call('/heartbeat', bearer(session.body.accessToken))).status, 401)
  assert.equal(worker.lastSeenAt, lastSeenAt)

  afterRead = () => { owner.role = 'user' }
  assert.equal((await call('/session', bearer(credential))).status, 401)
  assert.equal(worker.lastSeenAt, lastSeenAt)
})
