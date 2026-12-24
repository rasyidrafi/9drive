import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { Request } from 'express'
import type { UploadSession } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js')
const { receiveS3Session } = require('../src/modules/uploads/s3-session.js')

const session = { id: 'sid', userId: 'owner', targetConnectedAccountId: 'account', sizeBytes: 6n,
  fileName: 'sample.txt', mimeType: 'text/plain', folderId: null, status: 's3_ready' } as UploadSession
function body(bytes = 6) {
  return Object.assign(Readable.from([Buffer.from('sample')]), { headers: { 'content-length': String(bytes) } }) as unknown as Request
}

test('S3 sessions reject incomplete bodies before a provider write', async () => {
  await assert.rejects(receiveS3Session(body(5), session, 'account'), { code: 'UPLOAD_SIZE_MISMATCH' })
})

test('S3 session streams one fixed-length PUT, retries with the same key and publishes once', async t => {
  let state = 's3_ready'
  let puts = 0
  let published = 0
  const secret = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: any) => {
    assert.deepEqual(where, { userId: 'owner', connectedAccountId: 'account', status: 'active' })
    return { bucket: 'test', prefix: 'drive', quotaBytes: null, region: 'us-east-1', accessKeyIdEncrypted: secret, secretAccessKeyEncrypted: secret }
  })
  Reflect.set(prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    if (where.status !== state) return { count: 0 }
    state = data.status
    return { count: 1 }
  })
  Reflect.set(prisma, '$transaction', async (run: Function) => run({
    file: { create: async ({ data }: any) => { published++; return data } },
    uploadSession: { update: async ({ data }: any) => { state = data.status } },
    storageAccount: { updateMany: async ({ data }: any) => assert.equal(data.usedBytes.increment, 6n) },
  }))
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand) => {
    puts++
    assert.ok(command instanceof PutObjectCommand)
    assert.equal(command.input.ContentLength, 6)
    assert.equal(command.input.Key, 'drive/owner/sid/sample.txt')
    let text = ''
    for await (const chunk of command.input.Body as Readable) text += chunk
    assert.equal(text, 'sample')
    if (puts === 1) throw new Error('connection interrupted')
    return {}
  })
  await assert.rejects(receiveS3Session(body(), session, 'account'), /connection interrupted/)
  assert.equal(state, 's3_ready')
  assert.equal(published, 0)
  const file = await receiveS3Session(body(), session, 'account')
  assert.equal(file.providerFileId, 'drive/owner/sid/sample.txt')
  assert.equal(state, 'completed')
  await assert.rejects(receiveS3Session(body(), session, 'account'), { code: 'UPLOAD_SESSION_BUSY' })
  assert.equal(published, 1)
  assert.equal(puts, 2)
})
