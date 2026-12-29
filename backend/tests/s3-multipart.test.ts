import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  HeadObjectCommand, ListMultipartUploadsCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import type { Request } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { abortS3Multipart, getS3MultipartProgress, initS3Multipart, receiveS3MultipartPart, s3MultipartPartSize } =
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

function deferred() {
  let resolve!: () => void
  return { promise: new Promise<void>(done => { resolve = done }), resolve }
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
    assert.deepEqual(where, { connectedAccountId: 'account', userId: 'owner', status: 'active' })
    return { ...config, quotaBytes }
  })
  mock(prisma.uploadSession, 'create', async ({ data }: { data: SessionCreateData }) => {
    const row: UploadSession = {
      targetConnectedAccountId: null, folderId: null, expectedSha256: input.expectedSha256, s3Offset: 0n, s3UploadId: null,
      s3PartSize: null, s3Parts: null, cancelRequestedAt: null, s3UpdatedAt: null,
      googleSessionUri: null, errorMessage: null, createdAt: new Date(), completedAt: null,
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
    _sum: { sizeBytes: [...sessions.values()].filter(s => ['s3_multipart', 's3_busy', 's3_form', 's3_sending'].includes(s.status)).reduce((sum, s) => sum + s.sizeBytes, 0n) },
  }))
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray, accountId: string) => {
    assert.match(sql.join(''), /FOR UPDATE/)
    assert.equal(accountId, 'account')
    return [{ totalBytes: quotaBytes, availableBytes: state.availableBytes }]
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

test('parts use one S3 upload ID; retries, resumable offsets and concurrent writes are idempotent', async () => {
  const { sessions, files, state } = fixture()
  const inFlight = deferred()
  const unblock = deferred()
  const calls: number[] = []
  let key: string | undefined
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | UploadPartCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) {
      key = command.input.Key
      assert.match(key!, /^drive\/owner\/[^/]+\/test\.bin$/)
      assert.ok(command.input.Metadata?.['9drive-upload-session'])
      return { UploadId: 'provider-upload' }
    }
    assert.equal(command.input.UploadId, 'provider-upload')
    assert.equal(command.input.Key, key)
    if (command instanceof UploadPartCommand) {
      const ordinal = command.input.PartNumber!
      calls.push(ordinal)
      const body = command.input.Body as Readable
      assert.ok(body instanceof Readable)
      let length = 0
      for await (const chunk of body) length += chunk.length
      assert.equal(length, ordinal === 3 ? 37 : Number(part))
      assert.equal(command.input.ContentLength, length)
      if (ordinal === 1) { inFlight.resolve(); await unblock.promise }
      return { ETag: `"etag${ordinal}"` }
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    assert.deepEqual(command.input.MultipartUpload?.Parts, [1, 2, 3].map(n => ({ PartNumber: n, ETag: `"etag${n}"` })))
    return {}
  })
  const reply = await initS3Multipart(input, 'account')
  assert.deepEqual(reply, { provider: 's3', sessionId: reply.sessionId, partSize: Number(part), offset: 0 })
  const row = () => sessions.get(reply.sessionId)!
  const status = (offset: bigint) => ({ status: 'uploading', offset: String(offset), partSize: Number(part) })
  assert.deepEqual(await getS3MultipartProgress(row()), status(0n))
  await assert.rejects(receiveS3MultipartPart(request(part - 1n), { session: row(), start: 0n, end: part - 2n }), { code: 'INVALID_CONTENT_RANGE' })
  await assert.rejects(receiveS3MultipartPart(request(part - 1n), { session: row(), start: 0n, end: part - 1n }), { code: 'UPLOAD_SIZE_MISMATCH' })
  assert.deepEqual(await receiveS3MultipartPart(request(part), { session: row(), start: part, end: 2n * part - 1n }), { ...status(0n), code: 'UPLOAD_OFFSET_MISMATCH' })
  const first = receiveS3MultipartPart(request(part), { session: row(), start: 0n, end: part - 1n })
  await inFlight.promise
  assert.equal(row().status, 's3_busy')
  assert.deepEqual(await receiveS3MultipartPart(request(part), { session: row(), start: 0n, end: part - 1n }), { ...status(0n), code: 'UPLOAD_SESSION_BUSY' })
  await assert.rejects(abortS3Multipart(row()), { code: 'UPLOAD_SESSION_BUSY' })
  unblock.resolve()
  await first // Pretend the browser never received this reply.
  assert.deepEqual(await getS3MultipartProgress(row()), status(part))
  assert.deepEqual(await receiveS3MultipartPart(request(part), { session: row(), start: 0n, end: part - 1n }), status(part))
  assert.deepEqual(await receiveS3MultipartPart(request(part), { session: row(), start: part, end: 2n * part - 1n }), status(2n * part))
  assert.deepEqual(await receiveS3MultipartPart(request(37n), { session: row(), start: 2n * part, end: size - 1n }), { status: 'completed', offset: String(size) })
  assert.deepEqual(await getS3MultipartProgress(row()), { status: 'completed', offset: String(size) })
  assert.deepEqual(calls, [1, 2, 3])
  assert.equal(send.mock.calls.length, 5)
  assert.equal(files.get(reply.sessionId)?.providerFileId, key)
  assert.equal(state.audits, 1)
  assert.equal(row().s3UploadId, null)
})

test('recovers an expired write lease and finalizes exactly once after lost completion and DB rollback', async () => {
  const { files, sessions, state } = fixture()
  let key: string | undefined
  let sessionId: string | undefined
  let completeAttempts = 0
  let headCalls = 0
  const parts: number[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | UploadPartCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof CreateMultipartUploadCommand) {
      key = command.input.Key
      sessionId = command.input.Metadata?.['9drive-upload-session']
      return { UploadId: 'recover' }
    }
    assert.equal(command.input.Key, key)
    if (command instanceof UploadPartCommand) {
      parts.push(command.input.PartNumber!)
      for await (const _chunk of command.input.Body as Readable) { /* drain */ }
      return { ETag: 'etag' }
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      completeAttempts++
      if (completeAttempts === 1) throw new Error('reply lost')
      throw Object.assign(new Error('upload ID gone'), { name: 'NoSuchUpload' })
    }
    assert.ok(command instanceof HeadObjectCommand)
    headCalls++
    return { ContentLength: Number(size), Metadata: { '9drive-upload-session': sessionId } }
  })
  const id = (await initS3Multipart(input, 'account')).sessionId
  const row = () => sessions.get(id)!
  sessions.set(id, { ...row(), status: 's3_busy', s3UpdatedAt: new Date(0) })
  await receiveS3MultipartPart(request(part), { session: row(), start: 0n, end: part - 1n })
  await receiveS3MultipartPart(request(part), { session: row(), start: part, end: 2n * part - 1n })
  state.failCommit = true
  await assert.rejects(receiveS3MultipartPart(request(37n), { session: row(), start: 2n * part, end: size - 1n }), { code: 'S3_MULTIPART_FAILED' })
  assert.equal(row().s3Offset, 2n * part)
  assert.equal(files.size, 0)
  state.failCommit = false
  // HEAD confirmed that S3 settled, so DB rollback can be reconciled now.
  assert.deepEqual(await getS3MultipartProgress(row()), { status: 'completed', offset: String(size) })
  assert.deepEqual(await getS3MultipartProgress(row()), { status: 'completed', offset: String(size) })
  assert.equal(files.size, 1)
  assert.equal(state.audits, 1)
  assert.equal(completeAttempts, 2)
  assert.equal(headCalls, 2)
  assert.deepEqual(parts, [1, 2, 3])
})

for (const mismatch of ['session marker', 'object size'] as const) {
  test(`lost completion cannot publish an object with the wrong ${mismatch}`, async () => {
    const { files, sessions, state } = fixture()
    let sessionMarker: string | undefined
    let key: string | undefined
    const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof CreateMultipartUploadCommand) {
        sessionMarker = command.input.Metadata?.['9drive-upload-session']
        key = command.input.Key
        return { UploadId: 'uncertain' }
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        throw Object.assign(new Error('upload ID gone'), { name: 'NoSuchUpload' })
      }
      assert.ok(command instanceof HeadObjectCommand)
      return {
        ContentLength: Number(mismatch === 'object size' ? size - 1n : size),
        Metadata: { '9drive-upload-session': mismatch === 'session marker' ? 'other' : sessionMarker },
      }
    })
    const { sessionId } = await initS3Multipart(input, 'account')
    const session = sessions.get(sessionId)!
    assert.ok(key)
    sessions.set(sessionId, {
      ...session,
      s3Offset: 2n * part,
      s3Parts: { key, etags: ['first', 'second', 'final'] },
    })
    await assert.rejects(getS3MultipartProgress(sessions.get(sessionId)!), {
      code: 'UPLOAD_SESSION_EXPIRED',
    })
    assert.equal(send.mock.calls.length, 3)
    assert.equal(sessions.get(sessionId)?.s3Offset, 2n * part)
    assert.equal(sessions.get(sessionId)?.status, 's3_busy')
    assert.equal(files.size, 0)
    assert.equal(state.audits, 0)
  })
}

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

test('capped multipart admits only one concurrent session for a hash', async () => {
  const quota = size
  const { sessions, mock } = fixture(quota)
  const hash = 'a'.repeat(64)
  const locks: string[] = []
  mock(prisma, '$queryRaw', async (sql: TemplateStringsArray, id: string) => {
    assert.match(sql.join(''), /FOR UPDATE/)
    locks.push(id)
    return [{ totalBytes: quota, availableBytes: quota }]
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
  sessions.set(sessionId, { ...current, s3Parts: { key, etags: ['a', 'b', 'c'] }, s3Offset: 2n * part })
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
  assert.deepEqual(commands, ['abort', 'head'])
  assert.equal(files.size, 1)
  assert.equal(sessions.get(sessionId)?.status, 'completed')
  assert.equal(state.audits, 1)
  assert.equal(await abortS3Multipart(sessions.get(sessionId)!), 'completed')
})

test('multipart pending cancellation does not fence a fully received final part from publishing', async () => {
  const { sessions, files } = fixture()
  const inFlight = deferred()
  const finish = deferred()
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | UploadPartCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'provider' }
    if (command instanceof UploadPartCommand) {
      for await (const _chunk of command.input.Body as Readable) { /* drain */ }
      if (command.input.PartNumber === 3) { inFlight.resolve(); await finish.promise }
      return { ETag: 'etag' }
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    return {}
  })
  const { sessionId } = await initS3Multipart(input, 'account')
  const row = () => sessions.get(sessionId)!
  await receiveS3MultipartPart(request(part), { session: row(), start: 0n, end: part - 1n })
  await receiveS3MultipartPart(request(part), { session: row(), start: part, end: 2n * part - 1n })
  const final = receiveS3MultipartPart(request(37n), { session: row(), start: 2n * part, end: size - 1n })
  await inFlight.promise
  assert.equal((await requestUploadCancellation(row())).status, 'pending')
  assert.ok(row().cancelRequestedAt instanceof Date)
  finish.resolve()
  assert.equal((await final).status, 'completed')
  assert.equal(row().cancelRequestedAt, null)
  assert.equal(files.size, 1)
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

test('status, chunk and abort routes do not act on another owner’s multipart session', async () => {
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
  await assert.rejects(call('/resumable/chunk/:id'), /No session/)
  assert.deepEqual(await call('/resumable/:id'), { statusCode: 200, body: { status: 'canceled' } })
  assert.equal(send.mock.calls.length, 1)
  assert.equal(sessions.get(sessionId)?.s3UploadId, 'owner-only')
})

afterEach(() => { mock.restore() })
