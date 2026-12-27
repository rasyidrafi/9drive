import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spyOnFetch } from './fetch-spy.js'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { uploadRouter } = require('../src/modules/uploads/upload.routes.js') as typeof import('../src/modules/uploads/upload.routes.js')
const { claimGoogleSession, commitGoogleSession } = require('../src/modules/uploads/google-session.js') as typeof import('../src/modules/uploads/google-session.js')
const { sweepPendingCancellations } = require('../src/modules/uploads/upload-expiry.js') as typeof import('../src/modules/uploads/upload-expiry.js')

const secret = encryptText('fixture')
type SessionSeed = Pick<UploadSession, 'id' | 'userId' | 'targetConnectedAccountId' | 'folderId' | 'fileName' | 'mimeType' | 'sizeBytes' | 'status' | 'googleSessionUri' | 's3UpdatedAt' | 's3PartSize' | 's3Offset'>

const initial = (): SessionSeed => ({
  id: 'session', userId: 'owner', targetConnectedAccountId: 'account', folderId: null,
  fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: 6n, status: 'uploading',
  googleSessionUri: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture', s3UpdatedAt: null, s3PartSize: null, s3Offset: 0n,
})

function fixture(seed = initial(), onClaim?: () => void) {
  let row: any = { ...seed }
  let file: any = null
  let deletes = 0
  let writes = 0
  const mock = (target: object, name: string, value: Function) => {
    const original = Reflect.get(target, name)
    Reflect.set(target, name, value)
    onTestFinished(() => Reflect.set(target, name, original))
  }
  const matches = (where: any) => row &&
    (where.id === undefined || where.id === row.id) && (where.userId === undefined || where.userId === row.userId) &&
    (where.targetConnectedAccountId === undefined || where.targetConnectedAccountId === row.targetConnectedAccountId) &&
    (where.status === undefined || where.status === row.status) &&
    (where.s3UpdatedAt === undefined || where.s3UpdatedAt?.getTime() === row.s3UpdatedAt?.getTime()) &&
    (where.cancelRequestedAt === undefined || (where.cancelRequestedAt ?? null) === (row.cancelRequestedAt ?? null))
  mock(prisma.uploadSession, 'findFirst', async ({ where }: any) => matches(where) ? { ...row } : null)
  mock(prisma.uploadSession, 'findFirstOrThrow', async ({ where }: any) => {
    if (!matches(where)) throw new Error('not found')
    return { ...row }
  })
  mock(prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    writes++
    if (!matches(where)) return { count: 0 }
    row = { ...row, ...data }
    if (data.status === 's3_sending') onClaim?.()
    return { count: 1 }
  })
  mock(prisma.uploadSession, 'deleteMany', async ({ where }: any) => {
    deletes++
    if (!matches(where)) return { count: 0 }
    row = null
    return { count: 1 }
  })
  mock(prisma.connectedAccount, 'findFirstOrThrow', async () => ({
    id: 'account', userId: 'owner', status: 'connected', provider: seed.googleSessionUri ? 'google_drive' : 's3', providerConfigId: 'provider',
    accessTokenEncrypted: secret, refreshTokenEncrypted: secret, tokenExpiresAt: new Date(Date.now() + 3_600_000),
  }))
  mock(prisma.connectedAccount, 'findUniqueOrThrow', async () => { throw new Error('skip background quota') })
  mock(prisma.providerConfig, 'findUniqueOrThrow', async () => ({ clientIdEncrypted: secret, clientSecretEncrypted: secret, redirectUri: 'http://localhost' }))
  mock(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    connectedAccountId: 'account', bucket: 'bucket', prefix: 'drive', quotaBytes: null, region: 'us-east-1',
    accessKeyIdEncrypted: secret, secretAccessKeyEncrypted: secret,
  }))
  mock(prisma.storageAccount, 'updateMany', async () => ({ count: 1 }))
  mock(prisma.file, 'findFirst', async ({ where }: any) => file && file.providerFileId === where.providerFileId ? file : null)
  mock(prisma.file, 'create', async ({ data }: any) => { assert.equal(file, null); file = { id: 'file', ...data }; return file })
  mock(prisma.auditLog, 'create', async () => ({}))
  mock(prisma, '$transaction', async (run: Function) => run(prisma))
  return {
    get row() { return row }, get file() { return file }, get deletes() { return deletes }, get writes() { return writes },
    setRow(value: any) { row = value },
  }
}

function route(path: string, method: 'get' | 'put' | 'delete', req: any, onResponse?: (res: any) => void) {
  const layer = uploadRouter.stack.find(item => item.route?.path === path && item.route.stack.some(step => step.method === method))
  const handler = layer?.route?.stack.filter(step => step.method === method).at(-1)?.handle
  assert.ok(handler)
  const res: any = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false, destroyed: false })
  onResponse?.(res)
  return new Promise<{ statusCode: number; body: any }>((resolve, reject) => {
    res.set = (name: string, value: string) => { res[name] = value; return res }
    res.status = (code: number) => { res.statusCode = code; return res }
    res.json = (body: any) => { res.writableEnded = true; resolve({ statusCode: res.statusCode, body }); return res }
    Promise.resolve(handler(req, res, reject)).catch(reject)
  })
}

function request(complete = true) {
  const req = Object.assign(new PassThrough(), {
    params: { id: 'session' }, user: { id: 'owner' }, complete,
    headers: { 'content-range': 'bytes 0-5/6', 'content-length': '6' },
  })
  return req
}

test('resumable routes scope completed sessions to their owner before returning any status', async () => {
  const db = fixture({ ...initial(), userId: 'another-owner', status: 'completed' })
  await assert.rejects(route('/resumable/status/:id', 'get', request()), /not found/)
  await assert.rejects(route('/resumable/chunk/:id', 'put', request()), /not found/)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'canceled' })
  assert.equal(db.writes, 0)
  assert.equal(db.deletes, 0)
})

test('untrusted stored session locations receive no credentials, chunks, or cancellation requests', async () => {
  const db = fixture({ ...initial(), googleSessionUri: 'https://other.example.test/upload?upload_id=private-fixture' })
  const transport = spyOnFetch(async () => new Response(null, { status: 308 }))
  await assert.rejects(route('/resumable/status/:id', 'get', request()), { code: 'INVALID_UPLOAD_SESSION' })
  const chunk = request()
  chunk.end('abcdef')
  await assert.rejects(route('/resumable/chunk/:id', 'put', chunk), { code: 'INVALID_UPLOAD_SESSION' })
  const cancellation = await route('/resumable/:id', 'delete', request())
  assert.equal(cancellation.body.code, 'UPLOAD_CANCEL_PENDING')
  assert.equal(transport.mock.calls.length, 0)
  assert.equal(db.file, null)
  assert.equal(db.deletes, 0)
})

test('a resumable status query never follows redirects and releases ignored response bodies', async () => {
  fixture()
  let cancelled = false
  const transport = spyOnFetch(async () => new Response(new ReadableStream({
    cancel() { cancelled = true },
  }), { status: 308, headers: { Range: 'bytes=0-3', Location: 'https://other.example.test/' } }))
  const response = await route('/resumable/status/:id', 'get', request())
  assert.deepEqual(response.body, { status: 'uploading', offset: '4' })
  assert.equal(transport.mock.calls[0][1]?.redirect, 'manual')
  assert.equal(cancelled, true)
})

test('Google cancellation rechecks completion after DELETE and publishes exactly once', async () => {
  const db = fixture()
  const methods: string[] = []
  let queries = 0
  const fetchMock: Parameters<typeof spyOnFetch>[0] = async (_url, init) => {
    assert.ok(init?.method)
    methods.push(init.method)
    if (init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (++queries === 1) return new Response(null, { status: 308 })
    return Response.json({ id: 'google-object' })
  }
  spyOnFetch(fetchMock)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'completed' })
  assert.deepEqual(methods, ['PUT', 'DELETE', 'PUT'])
  assert.equal(db.row.status, 'completed')
  assert.equal(db.file.providerFileId, 'google-object')
  assert.equal(db.deletes, 0)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'completed' })
  assert.equal(methods.length, 3)
})

test('Google unfinished cancellation is idempotent and abandoned sessions cannot be resumed', async () => {
  const db = fixture()
  const methods: string[] = []
  const fetchMock: Parameters<typeof spyOnFetch>[0] = async (_url, init) => {
    assert.ok(init?.method)
    methods.push(init.method)
    return new Response(null, { status: init?.method === 'DELETE' ? 499 : 308 })
  }
  spyOnFetch(fetchMock)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'canceled' })
  assert.equal(db.row, null)
  assert.equal(db.file, null)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'canceled' })
  assert.deepEqual(methods, ['PUT', 'DELETE', 'PUT'])
  await assert.rejects(route('/resumable/chunk/:id', 'put', request()), /not found/)
})

test('an expired Google session is ambiguous, not evidence that no file completed', async () => {
  const db = fixture()
  spyOnFetch(async () => new Response(null, { status: 404 }))
  const response = await route('/resumable/:id', 'delete', request())
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.code, 'UPLOAD_CANCEL_PENDING')
  assert.ok(db.row.cancelRequestedAt instanceof Date)
  assert.equal(db.deletes, 0)
})

test('a disconnected Google PUT stays fenced; a stale lease can recover provider completion', async () => {
  const db = fixture()
  let started!: () => void
  const inFlight = new Promise<void>(resolve => { started = resolve })
  const fetchMock: Parameters<typeof spyOnFetch>[0] = async (_url, init) => {
    if (init?.body) {
      const { signal } = init
      assert.ok(signal)
      started()
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('disconnected')), { once: true })
      })
    }
    return Response.json({ id: 'google-object' })
  }
  spyOnFetch(fetchMock)
  const req = request(false)
  const put = route('/resumable/chunk/:id', 'put', req)
  await inFlight
  req.emit('aborted')
  await assert.rejects(put, /disconnected|aborted/i)
  assert.equal(db.row.status, 'google_busy')
  let pendingResponse: any
  const pending = await route('/resumable/:id', 'delete', request(), res => { pendingResponse = res })
  assert.equal(pending.statusCode, 409)
  assert.equal(pending.body.code, 'UPLOAD_CANCEL_PENDING')
  assert.ok(Number(pendingResponse['Retry-After']) > 0)
  assert.ok(db.row.cancelRequestedAt instanceof Date)
  assert.equal((await route('/resumable/chunk/:id', 'put', request())).body.code, 'UPLOAD_CANCEL_PENDING')
  const writes = db.writes
  assert.equal((await route('/resumable/:id', 'delete', request())).body.code, 'UPLOAD_CANCEL_PENDING')
  assert.equal(db.writes, writes, 'repeated pending requests do not rewrite the row')
  db.setRow({ ...db.row, s3UpdatedAt: new Date(0) })
  const originalFindMany = Reflect.get(prisma.uploadSession, 'findMany')
  Reflect.set(prisma.uploadSession, 'findMany', async ({ where }: any) => {
    assert.deepEqual(where.cancelRequestedAt, { not: null })
    return [db.row]
  })
  onTestFinished(() => Reflect.set(prisma.uploadSession, 'findMany', originalFindMany))
  await sweepPendingCancellations()
  assert.equal(db.row.status, 'completed')
  assert.equal(db.row.cancelRequestedAt, null)
  assert.equal(db.file.providerFileId, 'google-object')
})

test('a complete Google body keeps processing after disconnect; completion beats pending cancellation', async () => {
  const db = fixture()
  let started!: () => void
  let finish!: () => void
  const inFlight = new Promise<void>(resolve => { started = resolve })
  const finishProvider = new Promise<void>(resolve => { finish = resolve })
  let providerSignal: AbortSignal | undefined
  const fetchMock: Parameters<typeof spyOnFetch>[0] = async (_url, init) => {
    assert.ok(init?.signal)
    assert.ok(init.body instanceof Readable)
    providerSignal = init.signal
    for await (const _chunk of init.body) { /* consume full body */ }
    started()
    await finishProvider
    return Response.json({ id: 'google-object' })
  }
  spyOnFetch(fetchMock)
  const req = request(true)
  let res: any
  const put = route('/resumable/chunk/:id', 'put', req, value => { res = value })
  req.end('sample')
  await inFlight
  res.emit('close')
  assert.equal(providerSignal?.aborted, false)
  const pending = await route('/resumable/:id', 'delete', request())
  assert.equal(pending.body.code, 'UPLOAD_CANCEL_PENDING')
  finish()
  assert.equal((await put).body.status, 'completed')
  assert.equal(db.row.status, 'completed')
  assert.equal(db.row.cancelRequestedAt, null)
  assert.equal(db.file.providerFileId, 'google-object')
})

test('a complete single S3 PUT settles after browser disconnect and clears cancellation intent', async () => {
  const db = fixture({ ...initial(), googleSessionUri: null, status: 's3_ready' })
  let started!: () => void
  let finish!: () => void
  const inFlight = new Promise<void>(resolve => { started = resolve })
  const finishProvider = new Promise<void>(resolve => { finish = resolve })
  let providerSignal: AbortSignal | undefined
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown, options?: unknown) => {
    assert.ok(command instanceof PutObjectCommand)
    assert.ok(options && typeof options === 'object' && 'abortSignal' in options && options.abortSignal instanceof AbortSignal)
    providerSignal = options.abortSignal
    const { Body } = command.input
    assert.ok(Body instanceof Readable)
    for await (const _chunk of Body) { /* consume full body */ }
    started()
    await finishProvider
    return {}
  })
  const req = request(true)
  let res: any
  const put = route('/resumable/chunk/:id', 'put', req, value => { res = value })
  req.end('sample')
  await inFlight
  res.emit('close')
  assert.equal(providerSignal?.aborted, false)
  assert.equal((await route('/resumable/:id', 'delete', request())).body.code, 'UPLOAD_CANCEL_PENDING')
  finish()
  assert.equal((await put).body.status, 'completed')
  assert.equal(db.row.status, 'completed')
  assert.equal(db.row.cancelRequestedAt, null)
})

test('a photo disconnected before its first bytes stops before the S3 PUT and releases its unused lease', async () => {
  let started!: () => void
  const claimed = new Promise<void>(resolve => { started = resolve })
  const db = fixture({ ...initial(), googleSessionUri: null, status: 's3_ready', mimeType: 'image/jpeg' }, started)
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => { throw new Error('must not dispatch') })
  const req = request(false)
  const put = route('/resumable/chunk/:id', 'put', req)
  await claimed
  req.emit('aborted')
  await assert.rejects(put, /interrupt|abort|busy/i)
  assert.equal(db.row.status, 's3_ready')
  assert.equal(db.row.s3UpdatedAt, null)
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'canceled' })
  assert.equal(send.mock.calls.length, 0)
})

test('an old Google lease cannot publish after another process has reclaimed it', async () => {
  const db = fixture()
  const old = await claimGoogleSession(db.row)
  assert.ok(old)
  const future = Date.now() + 16 * 60_000
  spyOn(Date, 'now').mockImplementation(() => future)
  const current = await claimGoogleSession(db.row)
  assert.ok(current)
  await assert.rejects(commitGoogleSession(old, { accountId: 'account', response: Response.json({ id: 'google-object' }) }), { code: 'UPLOAD_SESSION_CLOSED' })
  assert.equal(db.file, null)
  assert.equal(db.row.s3UpdatedAt.getTime(), current.s3UpdatedAt!.getTime())
})

test('never-started S3 cancellation is a single fenced delete; lost PUT is recovered without object deletion', async () => {
  const db = fixture({ ...initial(), googleSessionUri: null, status: 's3_ready' })
  let heads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    heads++
    return { ContentLength: 6, ContentType: 'text/plain', Metadata: { '9drive-upload-session': 'session' } }
  })
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'canceled' })
  assert.equal(db.writes, 0)
  assert.equal(heads, 0)
  db.setRow({ ...initial(), googleSessionUri: null, status: 's3_sending', s3UpdatedAt: new Date(0) })
  assert.deepEqual((await route('/resumable/:id', 'delete', request())).body, { status: 'completed' })
  assert.equal(heads, 1)
  assert.equal(db.row.status, 'completed')
  assert.equal(db.file.providerFileId, 'drive/owner/session/test.txt')
})

test('pending S3 cancellation is swept only after its lease and cleans up without browser retry', async () => {
  const db = fixture({ ...initial(), googleSessionUri: null, status: 's3_sending', s3UpdatedAt: new Date() })
  let heads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof HeadObjectCommand)
    heads++
    throw Object.assign(new Error('missing'), { name: 'NotFound' })
  })
  assert.equal((await route('/resumable/:id', 'delete', request())).body.code, 'UPLOAD_CANCEL_PENDING')
  const original = Reflect.get(prisma.uploadSession, 'findMany')
  Reflect.set(prisma.uploadSession, 'findMany', async ({ where }: any) => {
    const busy = where.OR.find((condition: any) => condition.status.in.includes('s3_sending'))
    assert.ok(Date.now() - busy.s3UpdatedAt.lt.getTime() >= 15 * 60_000)
    return db.row.s3UpdatedAt < busy.s3UpdatedAt.lt ? [db.row] : []
  })
  onTestFinished(() => Reflect.set(prisma.uploadSession, 'findMany', original))
  await sweepPendingCancellations()
  assert.equal(heads, 0)
  assert.ok(db.row.cancelRequestedAt instanceof Date)
  db.setRow({ ...db.row, s3UpdatedAt: new Date(0) })
  await sweepPendingCancellations()
  assert.equal(heads, 1)
  assert.equal(db.row, null)
})


test('S3 starts receiving a camera photo before the client sends the final bytes', async () => {
  const db = fixture({ ...initial(), googleSessionUri: null, status: 's3_ready', mimeType: 'application/octet-stream', sizeBytes: 24n })
  const prefix = Buffer.from('0000ftypavif0000')
  const tail = Buffer.from('12345678')
  let started!: () => void
  const firstBytes = new Promise<void>(resolve => { started = resolve })
  const received: Buffer[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof PutObjectCommand)
    assert.equal(command.input.ContentType, 'image/avif')
    const { Body } = command.input
    assert.ok(Body instanceof Readable)
    for await (const chunk of Body) {
      assert.ok(Buffer.isBuffer(chunk))
      received.push(chunk)
      started()
    }
    return {}
  })
  const req = request(true)
  req.headers = { 'content-range': 'bytes 0-23/24', 'content-length': '24' }
  const put = route('/resumable/chunk/:id', 'put', req)
  req.write(prefix)
  await firstBytes
  req.end(tail)
  assert.equal((await put).body.status, 'completed')
  assert.equal(db.file.mimeType, 'image/avif')
  assert.deepEqual(Buffer.concat(received), Buffer.concat([prefix, tail]))
}, 3000)

afterEach(() => { mock.restore() })
