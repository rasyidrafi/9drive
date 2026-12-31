import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  HeadObjectCommand, ListMultipartUploadsCommand, ListPartsCommand, S3Client,
} from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { abortS3Multipart, getS3MultipartProgress, initS3Multipart, s3MultipartPartSize } =
  require('../src/modules/uploads/s3-multipart.js') as typeof import('../src/modules/uploads/s3-multipart.js')
const { requestUploadCancellation } = require('../src/modules/uploads/upload-cancellation.js') as typeof import('../src/modules/uploads/upload-cancellation.js')

const part = 8n * 1024n * 1024n
const size = 2n * part + 37n
const input = { userId: 'owner', folderId: null, fileName: 'test.bin', mimeType: 'application/octet-stream', sizeBytes: size,
  expectedSha256: 'a'.repeat(64), allowDuplicate: true }
const config = {
  connectedAccountId: 'account', bucket: 'test', prefix: 'drive', region: 'us-east-1',
  accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture'),
}

function request(length: bigint, actual = length) {
  const block = Buffer.alloc(64 * 1024)
  return Object.assign(Readable.from((function* () {
    for (let remaining = Number(actual); remaining > 0; remaining -= block.length) yield block.subarray(0, remaining)
  })(), { objectMode: false }), { headers: { 'content-length': String(length) }, complete: true }) as unknown as Request
}

type DBWhere = { id: string; userId?: string; status?: string; s3Offset?: bigint; s3UpdatedAt?: Date | null; cancelRequestedAt?: Date | null }
type SessionCreateData = Pick<UploadSession, 'id' | 'userId' | 'fileName' | 'mimeType' | 'sizeBytes' | 'status'> & Partial<UploadSession>

function fixture(quotaBytes: bigint | null = null) {
  const sessions = new Map<string, UploadSession>()
  const files = new Map<string, Record<string, unknown>>()
  const state = { availableBytes: quotaBytes, audits: 0, failCommit: false }
  const matches = (where: DBWhere) => {
    const row = sessions.get(where.id)
    if (!row || (where.userId !== undefined && row.userId !== where.userId) || (where.status !== undefined && row.status !== where.status) ||
      (where.s3Offset !== undefined && row.s3Offset !== where.s3Offset) ||
      (where.cancelRequestedAt !== undefined && (row.cancelRequestedAt ?? null) !== where.cancelRequestedAt) ||
      (where.s3UpdatedAt !== undefined && row.s3UpdatedAt?.getTime() !== where.s3UpdatedAt?.getTime())) return undefined
    return row
  }
  const mock = (delegate: object, name: string, impl: Function) => {
    const original = Reflect.get(delegate, name)
    Reflect.set(delegate, name, impl)
    onTestFinished(() => { Reflect.set(delegate, name, original) })
  }
  mock(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: { where: object }) => {
    assert.deepEqual(where, { connectedAccountId: 'account', userId: 'owner', status: 'active', connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' } })
    return { ...config, quotaBytes }
  })
  mock(prisma.s3StorageConfig, 'findFirst', async () => ({ quotaBytes }))
  mock(prisma.uploadSession, 'create', async ({ data }: { data: SessionCreateData }) => {
    if (sessions.has(data.id)) throw new Error('Duplicate session ID')
    const row: UploadSession = {
      targetConnectedAccountId: null, folderId: null, expectedSha256: input.expectedSha256, s3Offset: 0n, s3UploadId: null,
      s3PartSize: null, s3Parts: null, cancelRequestedAt: null, s3UpdatedAt: null,
      errorMessage: null, createdAt: new Date(), completedAt: null,
      ...data,
    }
    sessions.set(row.id, row)
    return { ...row }
  })
  mock(prisma.uploadSession, 'updateMany', async ({ where, data }: { where: DBWhere; data: Partial<UploadSession> }) => {
    const row = matches(where)
    if (row) sessions.set(row.id, { ...row, ...data })
    return { count: row ? 1 : 0 }
  })
  mock(prisma.uploadSession, 'findFirst', async ({ where }: { where: DBWhere }) => matches(where) ?? null)
  mock(prisma.uploadSession, 'findFirstOrThrow', async ({ where }: { where: DBWhere }) => {
    const row = matches(where)
    if (!row) throw new Error('No session')
    return row
  })
  mock(prisma.uploadSession, 'deleteMany', async ({ where }: { where: DBWhere }) => {
    const row = matches(where)
    if (row) sessions.delete(row.id)
    return { count: row ? 1 : 0 }
  })
  const usage = () => [...sessions.values()].filter(s => ['s3_multipart', 's3_busy'].includes(s.status)).reduce((sum, s) => sum + s.sizeBytes, 0n)
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray | { sql: string }, id: string) => {
    if ('sql' in sql) return [{ accountId: 'account', bytes: String(usage()) }]
    if (id === 'owner') {
      assert.match(sql.join(''), /FOR SHARE/)
      return [{ id }]
    }
    assert.match(sql.join(''), /FOR UPDATE/)
    assert.equal(id, 'account')
    return [{ id: 'quota-row' }]
  })
  mock(prisma.storageAccount, 'updateMany', async ({ data }: { data: { availableBytes?: { decrement: bigint } } }) => {
    if (state.availableBytes !== null) state.availableBytes -= data.availableBytes!.decrement
    return { count: 1 }
  })
  mock(prisma.file, 'create', async ({ data }: { data: { id: string } }) => {
    if (state.failCommit) throw new Error('DB disconnected at publish')
    assert.ok(!files.has(data.id), 'must not publish twice')
    files.set(data.id, data)
    return data
  })
  mock(prisma.auditLog, 'create', async () => { state.audits++ })
  let txTail = Promise.resolve()
  mock(prisma, '$transaction', (run: (db: typeof prisma) => Promise<unknown>) => {
    const pending = txTail.then(async () => {
      const original = new Map(sessions)
      const available = state.availableBytes
      try { return await run(prisma) } catch (error) {
        if (state.failCommit) {
          sessions.clear()
          for (const [key, row] of original) sessions.set(key, row)
          state.availableBytes = available
        }
        throw error
      }
    })
    txTail = pending.then(() => undefined, () => undefined)
    return pending
  })
  return { sessions, files, state, mock, usage }
}

test('S3 browser parts start at 8 MiB and respect the S3 part-count limit', () => {
  assert.equal(s3MultipartPartSize(size), Number(part))
  const tenGiB = 10n * 1024n ** 3n
  for (const bytes of [tenGiB - 1n, tenGiB, tenGiB + 1n]) {
    const partSize = BigInt(s3MultipartPartSize(bytes))
    assert.equal(partSize, 8n * 1024n ** 2n)
    assert.ok((bytes + partSize - 1n) / partSize <= 10_000n)
  }
  const max = 5n * 1024n ** 4n
  const largePart = BigInt(s3MultipartPartSize(max))
  assert.ok(largePart * 10_000n >= max)
  assert.ok(largePart <= 5n * 1024n ** 3n)
  assert.throws(() => s3MultipartPartSize(max + 1n), { code: 'UPLOAD_TOO_LARGE' })
})

test('capped multipart sessions reserve across requests and abort releases the hold without deleting a file', async () => {
  const { sessions, files, state } = fixture(size)
  const calls: string[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | AbortMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) { calls.push('create'); return { UploadId: 'capped' } }
    assert.ok(command instanceof AbortMultipartUploadCommand)
    assert.equal(command.input.UploadId, 'capped')
    calls.push('abort')
    return {}
  })
  const [first, second] = await Promise.allSettled([initS3Multipart(input, 'account'), initS3Multipart(input, 'account')])
  assert.ok(first.status === 'fulfilled' && second.status === 'rejected')
  assert.equal(second.reason.code, 'NO_ACCOUNT_WITH_ENOUGH_SPACE')
  assert.equal(state.availableBytes, size, 'holds are separate from bucket usage snapshots')
  await abortS3Multipart(sessions.get(first.value.sessionId)!)
  assert.equal(sessions.size, 0)
  assert.equal(files.size, 0)
  await initS3Multipart(input, 'account')
  assert.deepEqual(calls, ['create', 'abort', 'create'])
})

test('multipart admission rechecks the current cap under lock and ignores audit counters', async () => {
  const { sessions, mock } = fixture(size)
  let current = size - 1n
  mock(prisma.s3StorageConfig, 'findFirst', async () => ({ quotaBytes: current }))
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ UploadId: 'db-only' }))
  await assert.rejects(initS3Multipart(input, 'account'), { code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE' })
  assert.equal(send.mock.calls.length, 0, 'no provider request before admission')
  current = size
  await initS3Multipart(input, 'account')
  assert.equal(sessions.size, 1)
  assert.equal(send.mock.calls.length, 1)
})

test('capped multipart admits only one concurrent session for a hash', async () => {
  const quota = size
  const { sessions, mock, usage } = fixture(quota)
  const hash = 'a'.repeat(64)
  const locks: string[] = []
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray | { sql: string }, id: string) => {
    if ('sql' in sql) return [{ accountId: 'account', bytes: String(usage()) }]
    assert.match(sql.join(''), /FOR UPDATE/)
    locks.push(id)
    return [{ id: 'quota-row' }]
  })
  mock(prisma.file, 'findFirst', async () => null)
  mock(prisma.uploadSession, 'findFirst', async ({ where }: { where: { expectedSha256: string; userId: string } }) => {
    assert.equal(where.expectedSha256, hash)
    assert.equal(where.userId, input.userId)
    return [...sessions.values()].find((session) => session.expectedSha256 === hash) ?? null
  })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ UploadId: 'reserved' }))
  const hashed = { ...input, expectedSha256: hash, allowDuplicate: false }
  const results = await Promise.allSettled([
    initS3Multipart(hashed, 'account'),
    initS3Multipart(hashed, 'account'),
  ])
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
  const rejected = results.find((result) => result.status === 'rejected')
  assert.ok(rejected)
  assert.equal(rejected.reason.code, 'UPLOAD_IN_PROGRESS')
  assert.deepEqual(locks, ['account', 'owner', 'account', 'owner'])
  assert.equal(send.mock.calls.length, 1)
  assert.equal(sessions.size, 1)
})

const requestId = '0719b16e-0985-451d-a8ae-25bb620a33e6'
const initBody = {
  requestId, fileName: input.fileName, mimeType: input.mimeType, sizeBytes: String(size),
  sha256: input.expectedSha256, targetAccountId: 'account', allowDuplicate: true,
}

async function callInit(body: Record<string, unknown> = initBody) {
  const { initializeUpload } = await import('../src/modules/uploads/upload-route-init.js')
  const req = { user: { id: 'owner' }, body } as unknown as Parameters<typeof initializeUpload>[0]
  let code: number | undefined
  const res = {
    status: (status: number) => { code = status; return res },
    json: (body: unknown) => ({ code, body }),
  } as unknown as Parameters<typeof initializeUpload>[1]
  return await initializeUpload(req, res) as unknown as { code: number; body: { sessionId: string; offset: number } }
}

function mockInitRouting({ mock: mockDb }: ReturnType<typeof fixture>, quotaBytes: bigint | null) {
  let calls = 0
  mockDb(prisma.connectedAccount, 'findMany', async () => {
    calls++
    return [{ id: 'account', provider: 's3', status: 'connected', s3StorageConfig: { quotaBytes, status: 'active' } }]
  })
  return () => calls
}

test('replaying init skips routing and quota, preserves acknowledged progress, and checks the immutable declaration', async () => {
  const db = fixture(size)
  const routingCalls = mockInitRouting(db, size)
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ UploadId: 'only-one' }))
  const first = await callInit()
  assert.equal(first.code, 201)
  assert.notEqual(first.body.sessionId, requestId)
  assert.equal(first.body.offset, 0)
  assert.equal(db.usage(), size)
  assert.deepEqual(await callInit(), first)
  const row = db.sessions.get(first.body.sessionId)!
  db.sessions.set(row.id, { ...row, s3Offset: part })
  assert.equal((await callInit()).body.offset, Number(part))

  for (const change of [
    { allowDuplicate: false }, { fileName: 'different.bin' }, { mimeType: 'text/plain' },
    { sizeBytes: String(size - 1n) }, { sha256: 'b'.repeat(64) }, { folderId: 'new-folder' }, { targetAccountId: 'new-account' },
  ]) await assert.rejects(callInit({ ...initBody, ...change }), { code: 'UPLOAD_REQUEST_CONFLICT' })
  assert.equal(routingCalls(), 1)
  assert.equal(send.mock.calls.length, 1)
})

test('concurrent use of a key dispatches only the winning Create', async () => {
  const db = fixture()
  mockInitRouting(db, null)
  const entered = Promise.withResolvers<void>()
  const allowReply = Promise.withResolvers<void>()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
    entered.resolve()
    await allowReply.promise
    return { UploadId: 'winner' }
  })
  const first = callInit()
  const racing = assert.rejects(callInit(), { code: 'UPLOAD_SESSION_BUSY' })
  try {
    await entered.promise
    await racing
  } finally {
    allowReply.resolve()
  }
  const ready = await first
  assert.deepEqual(await callInit(), ready)
  assert.equal(db.sessions.size, 1)
  assert.equal(send.mock.calls.length, 1)
})

test('a lost DB acknowledgement for Create must not abort a committed upload', async () => {
  const db = fixture()
  mockInitRouting(db, null)
  const update = prisma.uploadSession.updateMany.bind(prisma.uploadSession)
  db.mock(prisma.uploadSession, 'updateMany', async (args: Parameters<typeof update>[0]) => {
    await update(args)
    throw new Error('Update committed before connection loss')
  })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand) => {
    assert.ok(command instanceof CreateMultipartUploadCommand)
    return { UploadId: 'committed' }
  })
  await assert.rejects(callInit(), { code: 'S3_MULTIPART_FAILED' })
  assert.equal((await callInit()).body.sessionId, [...db.sessions.keys()][0])
  assert.equal(send.mock.calls.length, 1)
})

test('cancellation reports completed when S3 completion won, even if abort returned success', async () => {
  const db = fixture()
  const { sessions, files, state } = db
  mockInitRouting(db, null)
  let key = ''
  let id = ''
  const commands: string[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | AbortMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof CreateMultipartUploadCommand) {
      key = command.input.Key!
      id = command.input.Metadata!['9drive-upload-session']
      return { UploadId: 'already-completed' }
    }
    if (command instanceof AbortMultipartUploadCommand) { commands.push('abort'); return {} }
    assert.ok(command instanceof HeadObjectCommand)
    commands.push('head')
    return { ContentLength: Number(size), Metadata: { '9drive-upload-session': id } }
  })
  const { body: { sessionId } } = await callInit()
  const current = sessions.get(sessionId)!
  assert.ok(current.s3Parts && typeof current.s3Parts === 'object' && !Array.isArray(current.s3Parts))
  sessions.set(sessionId, { ...current, s3Parts: { ...current.s3Parts, key, etags: ['a', 'b', 'c'], checksums: ['one', 'two', 'three'] }, s3Offset: 2n * part })
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
  assert.deepEqual(commands, ['abort', 'head'])
  assert.equal(files.size, 1)
  assert.equal(sessions.get(sessionId)?.status, 'completed')
  assert.equal(state.audits, 1)
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
  assert.equal((await callInit()).body.offset, Number(size))
})

async function callRequestCancel(userId = 'owner', id = requestId) {
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const route = uploadRouter.stack.find(({ route }) => route?.path === '/resumable/request/:requestId')?.route
  assert.ok(route)
  const handler = (route as unknown as { stack: Array<{ handle: Function }> }).stack.at(-1)!.handle
  const req = { user: { id: userId }, params: { requestId: id } }
  return await new Promise((resolve, reject) => {
    Promise.resolve(handler(req, { json: resolve }, reject)).catch(reject)
  })
}

test('request-key cancellation does not confirm missing rows or act on another owner, and fences delayed replays', async () => {
  const db = fixture()
  mockInitRouting(db, null)
  const calls: string[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | AbortMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) { calls.push('create'); return { UploadId: 'request-cancel' } }
    assert.ok(command instanceof AbortMultipartUploadCommand)
    calls.push('abort')
    assert.equal(command.input.UploadId, 'request-cancel')
    return {}
  })
  await assert.rejects(callRequestCancel(), { code: 'UPLOAD_REQUEST_NOT_FOUND' })
  await callInit()
  await assert.rejects(callRequestCancel('other-owner'), { code: 'UPLOAD_REQUEST_NOT_FOUND' })
  assert.deepEqual(await callRequestCancel(), { status: 'canceled' })
  assert.deepEqual(await callRequestCancel(), { status: 'canceled' })
  await assert.rejects(callInit(), { code: 'UPLOAD_SESSION_EXPIRED' })
  assert.deepEqual(calls, ['create', 'abort'])
  assert.equal(db.usage(), 0n)
})

test('expiry discovers a lost CreateMultipartUpload response without aborting another key', async () => {
  const db = fixture(size)
  const { sessions } = db
  mockInitRouting(db, size)
  const ids: string[] = []
  let creates = 0
  let malformed = true
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | ListMultipartUploadsCommand | AbortMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) { creates++; throw new Error('connection lost') }
    if (command instanceof ListMultipartUploadsCommand) {
      if (malformed) return { IsTruncated: true }
      const key = command.input.Prefix
      return { Uploads: [{ Key: key, UploadId: 'orphan' }, { Key: `${key}-other`, UploadId: 'other' }] }
    }
    assert.ok(command instanceof AbortMultipartUploadCommand)
    ids.push(command.input.UploadId!)
    return {}
  })
  await assert.rejects(callInit(), { code: 'S3_MULTIPART_FAILED' })
  await assert.rejects(callInit(), { code: 'UPLOAD_SESSION_BUSY' })
  assert.equal(creates, 1, 'never dispatch a second Create after an ambiguous result')
  assert.deepEqual(ids, [])
  assert.equal(db.usage(), size, 'retain the hold until expiry can check again after the create deadline')
  const id = [...sessions.keys()][0]!
  const expireLease = () => { sessions.set(id, { ...sessions.get(id)!, s3UpdatedAt: new Date(0) }) }
  expireLease()
  await assert.rejects(abortS3Multipart(sessions.get(id)!), { code: 'S3_MULTIPART_FAILED' })
  assert.equal(db.usage(), size, 'an incomplete provider listing is not proof of cleanup')
  await assert.rejects(callInit(), { code: 'UPLOAD_CANCEL_PENDING' })
  malformed = false
  expireLease()
  assert.equal((await requestUploadCancellation(sessions.get(id)!)).status, 'canceled')
  assert.deepEqual(ids, ['orphan'])
  assert.equal(db.usage(), 0n)
  await assert.rejects(callInit(), { code: 'UPLOAD_SESSION_EXPIRED' })
})

test('status and abort routes do not act on another owner’s multipart session', async () => {
  const { sessions } = fixture()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand) => {
    assert.ok(command instanceof CreateMultipartUploadCommand)
    return { UploadId: 'owner-only' }
  })
  const { sessionId } = await initS3Multipart(input, 'account')
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const call = (path: string) => {
    const route = uploadRouter.stack.find(layer => layer.route?.path === path)?.route
    assert.ok(route)
    const handler = (route as unknown as { stack: Array<{ handle: Function }> }).stack.at(-1)!.handle
    return new Promise<{ statusCode: number; body?: unknown }>((resolve, reject) => {
      const req = Object.assign(request(part), { params: { id: sessionId }, user: { id: 'different-user' } })
      const res = {
        statusCode: 200,
        json: (body: unknown) => resolve({ statusCode: res.statusCode, body }),
        sendStatus: (statusCode: number) => resolve({ statusCode }),
      }
      Promise.resolve(handler(req, res, reject)).catch(reject)
    })
  }
  await assert.rejects(call('/resumable/status/:id'), /No session/)
  assert.deepEqual(await call('/resumable/:id'), { statusCode: 200, body: { status: 'canceled' } })
  assert.equal(send.mock.calls.length, 1)
  assert.equal(sessions.get(sessionId)?.s3UploadId, 'owner-only')
})

test('multipart progress reports acknowledged metadata without provider calls', async () => {
  const send = spyOn(S3Client.prototype, 'send')
  const row = { status: 's3_multipart', sizeBytes: size, s3Offset: part, s3PartSize: Number(part),
    s3UploadId: 'upload', s3Parts: { key: 'key', etags: ['etag'], checksums: ['one'] } } as Partial<UploadSession> as UploadSession
  assert.deepEqual(await getS3MultipartProgress(row), { status: 'uploading', offset: String(part), partSize: Number(part) })
  assert.equal(send.mock.calls.length, 0)
})

test('direct acknowledgements advance only after matching S3 metadata and replay safely', async () => {
  const db = fixture()
  const { sessions, mock: mockDb } = db
  mockInitRouting(db, null)
  mockDb(prisma.connectedAccount, 'findFirst', async () => ({ id: 'account' }))
  const checksum = Buffer.from('b'.repeat(64), 'hex').toString('base64')
  let valid = false
  let lists = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | ListPartsCommand) => {
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    assert.ok(command instanceof ListPartsCommand)
    lists++
    return { Parts: [{ PartNumber: 1, Size: Number(part), ChecksumSHA256: valid ? checksum : 'wrong', ETag: 'etag' }] }
  })
  const { body: { sessionId } } = await callInit()
  const { acknowledgeUploadPart } = await import('../src/modules/uploads/upload-route-direct.js')
  const req = { params: { id: sessionId }, user: { id: 'owner' }, body: { offset: 0, bytes: Number(part), sha256: 'b'.repeat(64) } } as unknown as Parameters<typeof acknowledgeUploadPart>[0]
  let body: unknown
  const res = { json: (value: unknown) => { body = value; return res } } as unknown as Parameters<typeof acknowledgeUploadPart>[1]
  await assert.rejects(acknowledgeUploadPart(req, res), { code: 'UPLOAD_PART_MISMATCH' })
  assert.equal(sessions.get(sessionId)?.s3Offset, 0n)
  valid = true
  await acknowledgeUploadPart(req, res)
  assert.deepEqual(body, { status: 'uploading', offset: String(part), partSize: Number(part) })
  assert.equal((await callInit()).body.offset, Number(part), 'part updates preserve the init receipt')
  await acknowledgeUploadPart(req, res)
  assert.equal(lists, 2, 'a matching replay must not contact S3 again')
  req.body.sha256 = 'c'.repeat(64)
  await assert.rejects(acknowledgeUploadPart(req, res), { code: 'UPLOAD_OFFSET_MISMATCH' })
})

test('retrying an expired part URL rechecks the account before signing again', async () => {
  const { mock: mockDb } = fixture()
  let connected = true
  mockDb(prisma.connectedAccount, 'findFirst', async () => connected ? { id: 'account' } : null)
  spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({ UploadId: 'upload' }))
  const { sessionId } = await initS3Multipart(input, 'account')
  const { signUploadPart } = await import('../src/modules/uploads/upload-route-direct.js')
  const req = { params: { id: sessionId }, user: { id: 'owner' }, body: { offset: 0, bytes: Number(part), sha256: 'b'.repeat(64) } } as unknown as Parameters<typeof signUploadPart>[0]
  let body: { url: string } | undefined
  const res = { json: (value: { url: string }) => { body = value; return res } } as unknown as Parameters<typeof signUploadPart>[1]
  await signUploadPart(req, res)
  assert.equal(new URL(body!.url).searchParams.get('X-Amz-Expires'), '300')
  await signUploadPart(req, res)
  connected = false
  await assert.rejects(signUploadPart(req, res), { code: 'ACCOUNT_DISCONNECTED' })
})

test('legacy Google and single PUT sessions reject status and cancellation', async () => {
  const { sessions } = fixture()
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const call = async (path: string, row: UploadSession) => {
    sessions.set(row.id, row)
    const route = uploadRouter.stack.find(layer => layer.route?.path === path)?.route
    assert.ok(route)
    const handler = (route as unknown as { stack: Array<{ handle: Function }> }).stack.at(-1)!.handle
    const req = Object.assign(request(part), { params: { id: row.id }, user: { id: row.userId } })
    await new Promise((resolve, reject) => {
      Promise.resolve(handler(req, { json: resolve }, reject)).catch(reject)
    })
  }
  {
    const row = { id: 'legacy', userId: 'owner', status: 'completed', s3PartSize: null } as UploadSession
    await assert.rejects(call('/resumable/status/:id', row), { code: 'UPLOAD_PROVIDER_UNSUPPORTED' })
    await assert.rejects(call('/resumable/:id', row), { code: 'UPLOAD_PROVIDER_UNSUPPORTED' })
    await assert.rejects(requestUploadCancellation(row), { code: 'UPLOAD_PROVIDER_UNSUPPORTED' })
  }
})

async function callAck(sessionId: string, body: { offset: number; bytes: number; sha256: string }, userId = 'owner') {
  const { acknowledgeUploadPart } = await import('../src/modules/uploads/upload-route-direct.js')
  const req = { params: { id: sessionId }, user: { id: userId }, body } as unknown as Parameters<typeof acknowledgeUploadPart>[0]
  let reply: unknown
  const res = { json: (value: unknown) => { reply = value; return res } } as unknown as Parameters<typeof acknowledgeUploadPart>[1]
  await acknowledgeUploadPart(req, res)
  return reply
}

const shaHex = (letter: string) => letter.repeat(64)
const b64 = (letter: string) => Buffer.from(shaHex(letter), 'hex').toString('base64')
const finalBytes = Number(size - 2n * part)
const partBody = (offset: number, bytes: number, letter: string) => ({ offset, bytes, sha256: shaHex(letter) })

function listPartFor(partNumber: number, etag = `etag-${partNumber}`) {
  const letter = ['b', 'c', 'd'].at(partNumber - 1)
  if (!letter) return undefined
  return { PartNumber: partNumber, Size: partNumber < 3 ? Number(part) : finalBytes, ChecksumSHA256: b64(letter), ETag: etag }
}

function seedFinalManifest(db: ReturnType<typeof fixture>, sessionId: string, overrides: Partial<UploadSession> = {}) {
  const current = db.sessions.get(sessionId)!
  const receipt = current.s3Parts && typeof current.s3Parts === 'object' && !Array.isArray(current.s3Parts)
    ? current.s3Parts as { key: string }
    : { key: 'key' }
  db.sessions.set(sessionId, {
    ...current,
    ...overrides,
    status: overrides.status ?? 's3_multipart',
    s3Offset: 2n * part,
    s3Parts: {
      ...receipt,
      etags: ['etag-1', 'etag-2', 'etag-3'],
      checksums: [b64('b'), b64('c'), b64('d')],
    },
  })
}

async function setupFinalSession(db: ReturnType<typeof fixture>) {
  mockInitRouting(db, size)
  let created = 0
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand) => {
    assert.ok(command instanceof CreateMultipartUploadCommand)
    created++
    return { UploadId: 'upload' }
  })
  const { body: { sessionId } } = await callInit()
  assert.equal(created, 1)
  send.mockRestore()
  db.mock(prisma.connectedAccount, 'findFirst', async () => ({ id: 'account' }))
  return sessionId
}

test('repeat final acknowledgement replays durable manifest after publish DB failure without expiring or duplicating', async () => {
  const db = fixture(size)
  const sessionId = await setupFinalSession(db)
  const { sessions, files, state } = db
  const completes: string[][] = []
  let lists = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof ListPartsCommand) {
      lists++
      const partNumber = Number(command.input.PartNumberMarker ?? 0) + 1
      const part = listPartFor(partNumber)
      return { Parts: part ? [part] : [] } as never
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    completes.push((command.input.MultipartUpload?.Parts ?? []).map(item => item.ETag ?? ''))
    return {} as never
  })
  assert.deepEqual(await callAck(sessionId, partBody(0, Number(part), 'b')), { status: 'uploading', offset: String(part), partSize: Number(part) })
  assert.deepEqual(await callAck(sessionId, partBody(Number(part), Number(part), 'c')), { status: 'uploading', offset: String(2n * part), partSize: Number(part) })

  state.failCommit = true
  await assert.rejects(callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { code: 'S3_MULTIPART_FAILED' })
  const failed = sessions.get(sessionId)!
  assert.equal(failed.status, 's3_multipart')
  assert.equal(failed.s3Offset, 2n * part)
  assert.deepEqual((failed.s3Parts as { etags: string[] }).etags, ['etag-1', 'etag-2', 'etag-3'])
  assert.equal(files.size, 0)
  assert.equal(db.usage(), size, 'the reservation holds until publication commits')
  assert.equal(state.availableBytes, size)
  assert.equal((await callInit()).body.offset, Number(2n * part), 'init receipt survives the failed finalization')

  state.failCommit = false
  assert.deepEqual(await callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { status: 'completed', offset: String(size) })
  assert.equal(completes.length, 2)
  assert.deepEqual(completes[1], ['etag-1', 'etag-2', 'etag-3'])
  assert.equal(lists, 4, 'normal parts plus one fresh final-part reconciliation')
  assert.equal(files.size, 1)
  assert.equal(state.audits, 1)
  assert.equal(state.availableBytes, 0n)
  assert.equal(sessions.get(sessionId)?.status, 'completed')
  assert.equal(db.usage(), 0n)
})

test('lost completion reply recovers from exact object proof and missing object stays retryable', async () => {
  {
    const db = fixture(size)
    const sessionId = await setupFinalSession(db)
    seedFinalManifest(db, sessionId)
    const commands: string[] = []
    spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
      if (command instanceof ListPartsCommand) { commands.push('list'); throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' }) }
      if (command instanceof CompleteMultipartUploadCommand) { commands.push('complete'); throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' }) }
      assert.ok(command instanceof HeadObjectCommand)
      commands.push('head')
      return { ContentLength: Number(size), Metadata: { '9drive-upload-session': sessionId } } as never
    })
    assert.deepEqual(await callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { status: 'completed', offset: String(size) })
    assert.deepEqual(commands, ['list', 'complete', 'head'])
    assert.equal(db.files.size, 1)
    assert.equal(db.state.audits, 1)
  }
  {
    const db = fixture(size)
    const sessionId = await setupFinalSession(db)
    seedFinalManifest(db, sessionId)
    let objectPresent = false
    spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
      if (command instanceof ListPartsCommand) {
        const part = listPartFor(3)
        return { Parts: part ? [part] : [] } as never
      }
      if (command instanceof CompleteMultipartUploadCommand) throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' })
      assert.ok(command instanceof HeadObjectCommand)
      if (!objectPresent) throw Object.assign(new Error('missing'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
      return { ContentLength: Number(size), Metadata: { '9drive-upload-session': sessionId } } as never
    })
    await assert.rejects(callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { code: 'S3_MULTIPART_FAILED' })
    const kept = db.sessions.get(sessionId)!
    assert.equal(kept.status, 's3_busy')
    assert.equal(kept.s3Offset, 2n * part)
    assert.equal(db.files.size, 0, 'missing object never publishes')
    assert.equal(db.usage(), size, 'ambiguous completion retains the reservation')
    assert.equal(db.state.availableBytes, size)
    db.sessions.set(sessionId, { ...kept, s3UpdatedAt: new Date(0) })
    objectPresent = true
    assert.deepEqual(await getS3MultipartProgress(db.sessions.get(sessionId)!), { status: 'completed', offset: String(size) })
    assert.equal(db.files.size, 1)
    assert.equal(db.usage(), 0n)
    assert.equal(db.state.audits, 1)
  }
})

test('expired busy recovery reconciles a refreshed final part under fence before completion', async () => {
  const db = fixture(size)
  const sessionId = await setupFinalSession(db)
  seedFinalManifest(db, sessionId)
  db.sessions.set(sessionId, { ...db.sessions.get(sessionId)!, status: 's3_busy', s3UpdatedAt: new Date(0) })
  const completes: string[][] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof ListPartsCommand) {
      assert.equal(Number(command.input.PartNumberMarker), 2)
      const part = listPartFor(3, 'etag-3-reuploaded')
      return { Parts: part ? [part] : [] } as never
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    completes.push((command.input.MultipartUpload?.Parts ?? []).map(item => item.ETag ?? ''))
    return {} as never
  })
  const result = await getS3MultipartProgress(db.sessions.get(sessionId)!)
  assert.deepEqual(result, { status: 'completed', offset: String(size) })
  assert.deepEqual(completes, [['etag-1', 'etag-2', 'etag-3-reuploaded']])
  assert.equal(db.files.size, 1)
  assert.equal(db.state.audits, 1)
  assert.equal(db.usage(), 0n)
})

test('final replay does not adopt a different ETag without a matching provider checksum', async () => {
  const db = fixture(size)
  const sessionId = await setupFinalSession(db)
  seedFinalManifest(db, sessionId)
  const seeded = db.sessions.get(sessionId)!
  const manifest = seeded.s3Parts as { key: string; checksums: string[] }
  db.sessions.set(sessionId, { ...seeded, s3Parts: { ...manifest, etags: ['"a"', '"b"', '"original"'], unreported: true } })
  let etag = '"replacement"'
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof ListPartsCommand) {
      return { Parts: [{ PartNumber: 3, Size: finalBytes, ETag: etag }] } as never
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    assert.equal(command.input.MultipartUpload?.Parts?.at(-1)?.ETag, '"original"')
    return {} as never
  })
  await assert.rejects(callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { code: 'S3_MULTIPART_FAILED' })
  assert.equal(db.files.size, 0)
  assert.equal(db.usage(), size)
  etag = '"original"'
  assert.deepEqual(await callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { status: 'completed', offset: String(size) })
})

test('missing final part metadata keeps the session active until fresh proof completes it', async () => {
  const db = fixture(size)
  const sessionId = await setupFinalSession(db)
  seedFinalManifest(db, sessionId)
  let partPresent = false
  let completes = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof ListPartsCommand) {
      const part = listPartFor(3)
      return { Parts: partPresent && part ? [part] : [] } as never
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    completes++
    return {} as never
  })
  await assert.rejects(callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { code: 'S3_MULTIPART_FAILED' })
  const kept = db.sessions.get(sessionId)!
  assert.equal(kept.status, 's3_multipart')
  assert.equal(kept.s3Offset, 2n * part)
  assert.deepEqual((kept.s3Parts as { etags: string[] }).etags, ['etag-1', 'etag-2', 'etag-3'])
  assert.equal(completes, 0, 'never completes without fresh part proof')
  assert.equal(db.files.size, 0)
  assert.equal(db.usage(), size)
  assert.equal(db.state.availableBytes, size)
  partPresent = true
  assert.deepEqual(await callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { status: 'completed', offset: String(size) })
  assert.equal(completes, 1)
  assert.equal(db.files.size, 1)
})

test('competing cancellation during finalization records intent while successful completion publishes once', async () => {
  const db = fixture(size)
  const sessionId = await setupFinalSession(db)
  seedFinalManifest(db, sessionId)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof ListPartsCommand) {
      const part = listPartFor(3)
      return { Parts: part ? [part] : [] } as never
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    started.resolve()
    await gate.promise
    return {} as never
  })
  const completion = callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd'))
  await started.promise
  const pending = await requestUploadCancellation(db.sessions.get(sessionId)!)
  assert.equal(pending.status, 'pending')
  assert.equal(db.sessions.get(sessionId)?.cancelRequestedAt instanceof Date, true)
  gate.resolve()
  assert.deepEqual(await completion, { status: 'completed', offset: String(size) })
  const done = db.sessions.get(sessionId)!
  assert.equal(done.status, 'completed')
  assert.equal(done.cancelRequestedAt, null)
  assert.equal(db.files.size, 1)
  assert.equal(db.state.audits, 1)
  assert.equal(await abortS3Multipart(db.sessions.get(sessionId)!), 'completed')
  assert.equal(db.files.size, 1)
  assert.equal(db.state.audits, 1)
})

test('stale expired-busy worker loses the fence and cannot publish after a competing retry completes', async () => {
  const db = fixture()
  const sessionId = await setupFinalSession(db)
  seedFinalManifest(db, sessionId)
  db.sessions.set(sessionId, { ...db.sessions.get(sessionId)!, status: 's3_busy', s3UpdatedAt: new Date(0) })
  const firstList = Promise.withResolvers<unknown>()
  let listCalls = 0
  let completeCalls = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: ListPartsCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof ListPartsCommand) {
      listCalls++
      if (listCalls === 1) return await firstList.promise as never
      const part = listPartFor(3)
      return { Parts: part ? [part] : [] } as never
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      completeCalls++
      if (completeCalls > 1) throw Object.assign(new Error('gone'), { name: 'NoSuchUpload' })
      return {} as never
    }
    assert.ok(command instanceof HeadObjectCommand)
    return { ContentLength: Number(size), Metadata: { '9drive-upload-session': sessionId } } as never
  })
  const realNow = Date.now()
  const stale = callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd'))
  const staleAssertion = assert.rejects(stale, { code: 'UPLOAD_SESSION_BUSY' })
  while (listCalls === 0) await new Promise(resolve => setTimeout(resolve, 1))
  db.sessions.set(sessionId, { ...db.sessions.get(sessionId)!, s3UpdatedAt: new Date(0) })
  spyOn(Date, 'now').mockImplementation(() => realNow + 1_000)
  assert.deepEqual(await callAck(sessionId, partBody(Number(2n * part), finalBytes, 'd')), { status: 'completed', offset: String(size) })
  firstList.resolve({ Parts: [listPartFor(3)] })
  await staleAssertion
  assert.equal(completeCalls, 2)
  assert.equal(db.files.size, 1)
  assert.equal(db.state.audits, 1)
  assert.equal(db.sessions.get(sessionId)?.status, 'completed')
})

afterEach(() => { mock.restore() })
