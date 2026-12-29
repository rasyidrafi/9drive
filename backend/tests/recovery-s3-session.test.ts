import { afterEach, onTestFinished, spyOn, test, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { Request } from 'express'
import type { UploadSession } from '@prisma/client'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), MEDIA_RECOVERY_ENABLED: 'true' })
const { prisma } = await import('../src/config/prisma.js')
const { encryptText } = await import('../src/utils/crypto.js')
const { receiveS3Session, recoverS3Session } = await import('../src/modules/uploads/s3-session.js')

const session = { id: 'sid', userId: 'owner', targetConnectedAccountId: 'account', sizeBytes: 6n,
  expectedSha256: 'a'.repeat(64), fileName: 'sample.txt', mimeType: 'text/plain', folderId: null,
  status: 's3_ready', s3UpdatedAt: null, cancelRequestedAt: null } as UploadSession
function body() {
  return Object.assign(Readable.from([Buffer.from('sample')]), { headers: { 'content-length': '6' } }) as unknown as Request
}

function setup(initial: UploadSession, failEnqueue = false) {
  let row = initial
  const records: Array<{ data: Array<{ status: string; sourceSha256: string | null }> }> = []
  const swaps: Array<[object, string, unknown]> = []
  function replace(target: object, key: string, value: unknown) {
    swaps.push([target, key, Reflect.get(target, key)])
    Reflect.set(target, key, value)
  }
  onTestFinished(() => { for (const [target, key, value] of swaps.reverse()) Reflect.set(target, key, value) })
  const secret = encryptText('fixture')
  replace(prisma.auditLog, 'create', async () => ({}))
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ connectedAccountId: 'account', bucket: 'test',
    prefix: 'drive', quotaBytes: null, region: 'us-east-1', accessKeyIdEncrypted: secret, secretAccessKeyEncrypted: secret }))
  const update = async ({ where, data }: any) => {
    if (where.status !== row.status || where.s3UpdatedAt?.getTime() !== row.s3UpdatedAt?.getTime()) return { count: 0 }
    row = { ...row, ...data }; return { count: 1 }
  }
  replace(prisma.uploadSession, 'updateMany', update)
  replace(prisma, '$transaction', async (run: Function) => {
    const before = row
    try {
      return await run({
        file: { create: async ({ data }: any) => ({ ...data, status: 'active', deletedAt: null, contentSha256: null }) },
        uploadSession: { updateMany: update }, storageAccount: { updateMany: async () => ({ count: 1 }) },
        mediaRecoveryJob: { createMany: async (args: typeof records[number]) => {
          if (failEnqueue) throw new Error('queue failed')
          records.push(args); return { count: 1 }
        } },
      })
    } catch (error) { row = before; throw error }
  })
  return { records, current: () => row }
}

test('single PUT registers recovery while publishing the session', async () => {
  const { records, current } = setup(session)
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: PutObjectCommand) => {
    assert.ok(command instanceof PutObjectCommand)
    for await (const _chunk of command.input.Body as Readable) { /* consume */ }
    return {}
  })
  await receiveS3Session(body(), { session, accountId: 'account' })
  assert.equal(current().status, 'completed')
  assert.equal(records.length, 1)
  assert.equal(records[0]?.data[0]?.status, 'WAITING_SOURCE')
})

test('queue failure aborts session publication', async () => {
  const { records, current } = setup(session, true)
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: PutObjectCommand) => {
    for await (const _chunk of command.input.Body as Readable) { /* consume */ }
    return {}
  })
  await assert.rejects(receiveS3Session(body(), { session, accountId: 'account' }), /queue failed/)
  assert.notEqual(current().status, 'completed')
  assert.equal(records.length, 0)
})

test('recovered accepted PUT registers the same waiting recovery job', async () => {
  const locked = { ...session, status: 's3_sending', s3UpdatedAt: new Date(0) }
  const { records, current } = setup(locked)
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand) => {
    assert.ok(command instanceof HeadObjectCommand)
    return { ContentLength: 6, ContentType: 'text/plain', Metadata: { '9drive-upload-session': 'sid' } }
  })
  assert.equal(await recoverS3Session(locked, false), 'completed')
  assert.equal(current().status, 'completed')
  assert.equal(records.length, 1)
  assert.equal(records[0]?.data[0]?.status, 'WAITING_SOURCE')
})
afterEach(() => { mock.restore() })
