import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { HeadBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

// The Prisma and AWS operations below are mocked; no services are used.
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  MAX_UPLOAD_BYTES: '4',
})

async function loadServices() {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const s3 = await import('../src/modules/s3/s3.service.js')
  const config = {
    bucket: 'test-bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'), quotaBytes: null, prefix: '9drive',
  }
  return { ...s3, prisma, config }
}

function mockDb(delegate: object, method: string, replacement: Function) {
  // Prisma's Proxy synthesizes delegates via get(), not property descriptors.
  const original = Reflect.get(delegate, method)
  Reflect.set(delegate, method, replacement)
  onTestFinished(() => { Reflect.set(delegate, method, original) })
}

test('buildS3ObjectKey fits providerFileId without splitting Unicode code points', async () => {
  const { buildS3ObjectKey } = await loadServices()
  const userId = '00000000-0000-4000-8000-000000000001'
  const fileId = '00000000-0000-4000-8000-000000000002'
  const parent = `9drive/📁/${userId}/${fileId}/`
  const config = { prefix: '/9drive/📁/' }
  assert.equal(buildS3ObjectKey(config, { userId, fileId, fileName: 'long/😀.mp4' }), `${parent}long-😀.mp4`)
  const key = buildS3ObjectKey(config, { userId, fileId, fileName: '😀'.repeat(150) + '.mp4' })
  assert.equal(Array.from(key).length, 191)
  assert.equal(key, parent + '😀'.repeat(191 - Array.from(parent).length))
  assert.throws(() => buildS3ObjectKey({ prefix: 'a'.repeat(191) }, { userId, fileId, fileName: 'test.mp4' }), /prefix is too long/)
})

test('measureS3Quota accepts an unsaved config and uses every LIST page', async () => {
  const { config, measureS3Quota, prisma, testS3Connection } = await loadServices()
  mockDb(prisma.s3StorageConfig, 'findFirstOrThrow', () => assert.fail('must not load a persisted config'))
  mockDb(prisma.storageAccount, 'upsert', () => assert.fail('must not persist measured quota'))
  const tokens: Array<string | undefined> = []
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadBucketCommand | ListObjectsV2Command) => {
    assert.equal(command.input.Bucket, config.bucket)
    if (command instanceof HeadBucketCommand) return {}
    const token = command.input.ContinuationToken
    tokens.push(token)
    return token ? { Contents: [{ Size: 5 }] } : { Contents: [{ Size: 2 }, { Size: 3 }], NextContinuationToken: 'next' }
  })

  const { prefix: _prefix, quotaBytes: _quotaBytes, ...connection } = config
  await testS3Connection(connection)
  assert.ok(send.mock.calls[0][0] instanceof HeadBucketCommand)
  const quota = await measureS3Quota({ ...connection, quotaBytes: 15n })
  assert.deepEqual(tokens, [undefined, 'next'])
  assert.deepEqual(quota, { totalBytes: 15n, usedBytes: 10n, availableBytes: 5n, lastSyncedAt: quota.lastSyncedAt })
  assert.ok(quota.lastSyncedAt instanceof Date)
})

test('a stale capped LIST cannot overwrite a later upload commit', async () => {
  const { config, prisma, syncS3Quota } = await loadServices()
  let storage = { totalBytes: 100n, usedBytes: 0n, availableBytes: 100n, updatedAt: new Date(0) }
  mockDb(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ ...config, quotaBytes: 100n }))
  mockDb(prisma.storageAccount, 'findUnique', async () => storage)
  mockDb(prisma.storageAccount, 'findUniqueOrThrow', async () => storage)
  const retry = mock(async () => ({}))
  mockDb(prisma.compressionQuotaRefresh, 'upsert', retry)
  const update = mock(async ({ where, data }: { where: typeof storage; data: typeof storage }) => {
    if (where.usedBytes !== storage.usedBytes || where.availableBytes !== storage.availableBytes) return { count: 0 }
    storage = data
    return { count: 1 }
  })
  mockDb(prisma.storageAccount, 'updateMany', update)
  spyOn(S3Client.prototype, 'send').mockImplementation(async (cmd: ListObjectsV2Command) => {
    assert.ok(cmd instanceof ListObjectsV2Command)
    storage = { ...storage, usedBytes: 60n, availableBytes: 40n }
    return { Contents: [] }
  })
  assert.equal((await syncS3Quota('account')).availableBytes, 40n)
  assert.equal(update.mock.calls.length, 1)
  assert.equal(retry.mock.calls.length, 1)
})

afterEach(() => { mock.restore() })
