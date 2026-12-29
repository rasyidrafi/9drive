import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand, CreateMultipartUploadCommand,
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
  mock(prisma.uploadSession, 'create', async ({ data }: { data: SessionCreateData }) => {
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
  mock(prisma.compressionObject, 'aggregate', async () => ({ _sum: { bytes: 0n } }))
  mock(prisma.uploadSession, 'aggregate', async () => ({
    _sum: { sizeBytes: [...sessions.values()].filter(s => ['s3_multipart', 's3_busy'].includes(s.status)).reduce((sum, s) => sum + s.sizeBytes, 0n) },
  }))
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray, accountId: string) => {
    assert.match(sql.join(''), /FOR UPDATE/)
    assert.equal(accountId, 'account')
    return [{ totalBytes: quotaBytes, availableBytes: state.availableBytes, lastSyncedAt: new Date() }]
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
  return { sessions, files, state, mock }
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

test('the locked quota row must still be fresh and consistent when reserving a multipart upload', async () => {
  const { sessions, mock } = fixture(size)
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => { throw new Error('unexpected storage request') })
  for (const row of [
    { availableBytes: size, lastSyncedAt: new Date(Date.now() - 300_001) },
    { availableBytes: size, lastSyncedAt: null },
    { availableBytes: size + 1n, lastSyncedAt: new Date() },
  ]) {
    mock(prisma, '$queryRaw', async () => [{ totalBytes: size, ...row }])
    await assert.rejects(initS3Multipart(input, 'account'), { code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE' })
  }
  assert.equal(sessions.size, 0)
  assert.equal(send.mock.calls.length, 0)
})

test('capped multipart admits only one concurrent session for a hash', async () => {
  const quota = size
  const { sessions, mock } = fixture(quota)
  const hash = 'a'.repeat(64)
  const locks: string[] = []
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray, id: string) => {
    assert.match(sql.join(''), /FOR UPDATE/)
    locks.push(id)
    return [{ totalBytes: quota, availableBytes: quota, lastSyncedAt: new Date() }]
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

test('cancellation reports completed when S3 completion won, even if abort returned success', async () => {
  const { sessions, files, state } = fixture()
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
  const { sessionId } = await initS3Multipart(input, 'account')
  const current = sessions.get(sessionId)!
  sessions.set(sessionId, { ...current, s3Parts: { key, etags: ['a', 'b', 'c'], checksums: ['one', 'two', 'three'] }, s3Offset: 2n * part })
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
  assert.deepEqual(commands, ['abort', 'head'])
  assert.equal(files.size, 1)
  assert.equal(sessions.get(sessionId)?.status, 'completed')
  assert.equal(state.audits, 1)
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
})

test('expiry discovers a lost CreateMultipartUpload response without aborting another key', async () => {
  const { sessions } = fixture()
  const ids: string[] = []
  let found = true
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | ListMultipartUploadsCommand | AbortMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) throw new Error('connection lost')
    if (command instanceof ListMultipartUploadsCommand) {
      const key = command.input.Prefix
      return { Uploads: [...(found ? [{ Key: key, UploadId: 'orphan' }] : []), { Key: `${key}-other`, UploadId: 'other' }] }
    }
    assert.ok(command instanceof AbortMultipartUploadCommand)
    ids.push(command.input.UploadId!)
    found = false
    return {}
  })
  await assert.rejects(initS3Multipart(input, 'account'), { code: 'S3_MULTIPART_FAILED' })
  assert.deepEqual(ids, ['orphan'])
  assert.equal(sessions.size, 1, 'retain the key until expiry can check again after the create deadline')
  const [row] = sessions.values()
  sessions.set(row.id, { ...row, s3UpdatedAt: new Date(0) })
  assert.equal(await abortS3Multipart(sessions.get(row.id)!), 'canceled')
  assert.equal(sessions.size, 0)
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
  const { sessions, mock: mockDb } = fixture()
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
  const { sessionId } = await initS3Multipart(input, 'account')
  const { acknowledgeUploadPart } = await import('../src/modules/uploads/upload-route-direct.js')
  const req = { params: { id: sessionId }, user: { id: 'owner' }, body: { offset: 0, bytes: Number(part), sha256: 'b'.repeat(64) } } as unknown as Parameters<typeof acknowledgeUploadPart>[0]
  let body: unknown
  const res = { json: (value: unknown) => { body = value; return res } } as unknown as Parameters<typeof acknowledgeUploadPart>[1]
  await assert.rejects(acknowledgeUploadPart(req, res), { code: 'UPLOAD_PART_MISMATCH' })
  assert.equal(sessions.get(sessionId)?.s3Offset, 0n)
  valid = true
  await acknowledgeUploadPart(req, res)
  assert.deepEqual(body, { status: 'uploading', offset: String(part), partSize: Number(part) })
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

afterEach(() => { mock.restore() })
