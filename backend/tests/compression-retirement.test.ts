import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { DeleteObjectCommand, GetBucketVersioningCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@127.0.0.1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { reconcile } = require('../src/modules/compression/object-journal.js') as typeof import('../src/modules/compression/object-journal.js')

const { validationFingerprint } = require('../src/modules/compression/worker-proof.js') as typeof import('../src/modules/compression/worker-proof.js')
const modifiedMs = Date.UTC(2026, 1, 1)
function fixture(dated = false, stillVisible = false) {
  const stub = (target: object, name: string, fn: (...args: any[]) => unknown) => {
    const original = Reflect.get(target, name)
    Reflect.set(target, name, fn)
    onTestFinished(() => { Reflect.set(target, name, original) })
  }
  const row = { id: 'row', accountId: 'account', userId: 'owner', objectId: 'old', jobId: 'job',
    state: 'retire', etag: '"old"', bytes: 100n, nextCheck: new Date(0), session: null, createdAt: new Date(0), updatedAt: new Date(0) }
  const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'new',
    sizeBytes: 20n, contentSha256: 'a'.repeat(64), checksum: '"new"' }
  const job = { id: 'job', fileId: 'file', userId: 'owner', status: 'completed', objectId: 'new', outputEtag: '"new"', file }
  if (dated) {
    const digest = 'b'.repeat(64)
    row.etag = `modified:${modifiedMs}:${digest}`
    Object.assign(job, { sourceEtag: row.etag, originalBytes: row.bytes, sha256: file.contentSha256 })
    Object.assign(job, { workerProof: validationFingerprint({ ...job, file: { contentSha256: digest } } as never, job.outputEtag) })
  }
  const events: string[] = []
  let deleted = false
  let referenced = false
  let newEtag = '"new"'
  let oldEtag = dated ? '""' : '"old"'
  let time = modifiedMs
  let versioning: 'Enabled' | undefined
  stub(prisma.connectedAccount, 'findFirst', async () => ({ id: 'account', userId: 'owner', status: 'connected', provider: 's3' }))
  stub(prisma.compressionJob, 'findUnique', async () => job)
  stub(prisma.file, 'findFirst', async () => referenced ? { id: 'other' } : null)
  const key = encryptText('fixture')
  stub(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: key, secretAccessKeyEncrypted: key, quotaBytes: null }))
  stub(prisma, '$transaction', async run => run(prisma))
  stub(prisma.compressionObject, 'deleteMany', async () => { events.push('journal'); return { count: 1 } })
  stub(prisma.compressionQuotaRefresh, 'upsert', async () => { events.push('quota') })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | DeleteObjectCommand | GetBucketVersioningCommand) => {
    if (command instanceof GetBucketVersioningCommand) return { Status: versioning }
    if (command instanceof HeadObjectCommand) {
      const isNew = command.input.Key === 'new'
      events.push(`head:${command.input.Key}`)
      if (!isNew && deleted && !stillVisible) throw Object.assign(new Error(), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
      return { LastModified: new Date(time), ContentLength: isNew ? 20 : 100, ETag: isNew ? newEtag : oldEtag, ContentType: 'video/mp4' }
    }
    assert.ok(command instanceof DeleteObjectCommand)
    assert.equal(command.input.Key, 'old')
    if (dated) {
      assert.equal(command.input.IfMatch, undefined)
      assert.equal(command.input.IfMatchLastModifiedTime?.getTime(), modifiedMs)
      assert.equal(command.input.IfMatchSize, 100)
    } else assert.equal(command.input.IfMatch, '"old"')
    deleted = true
    events.push('delete:old')
    return { $metadata: { httpStatusCode: 204 } }
  })
  onTestFinished(() => { send.mockRestore() })
  return { row, job, events, changeTime: () => { time += 1000 }, reference: () => { referenced = true }, changeNew: () => { newEtag = '"changed"' }, changeOld: () => { oldEtag = '"changed"' }, enableVersioning: () => { versioning = 'Enabled' } }
}

test('old object retires only after published output is verified and no file references it', async () => {
  const { row, events } = fixture()
  await reconcile(row)
  assert.deepEqual(events, ['head:new', 'head:old', 'delete:old', 'head:old', 'journal', 'quota'])
})

test('retirement keeps original when output changes, source changes, or another file references it', async () => {
  const f = fixture()
  f.changeNew()
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})

test('retirement keeps original if source generation changes', async () => {
  const f = fixture()
  f.changeOld()
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})

test('retirement keeps original while another file references it', async () => {
  const f = fixture()
  f.reference()
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})

test('retirement keeps original until replacement publication has completed', async () => {
  const f = fixture()
  f.job.status = 'review'
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})


test('retirement refuses a versioned bucket rather than leaving hidden source versions', async () => {
  const f = fixture()
  f.enableVersioning()
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})


test('dated source retires with worker digest proof, date and size conditions', async () => {
  const f = fixture(true)
  await reconcile(f.row)
  assert.deepEqual(f.events, ['head:new', 'head:old', 'delete:old', 'head:old', 'journal', 'quota'])
})

test('dated source survives a changed modification time or invalid worker proof', async () => {
  const f = fixture(true)
  f.changeTime()
  await assert.rejects(reconcile(f.row))
  Object.assign(f.job, { workerProof: 'invalid' })
  await assert.rejects(reconcile(f.row))
  assert.ok(!f.events.includes('delete:old'))
})

test('retirement stays pending if a gateway acknowledges deletion but still serves the original', async () => {
  const f = fixture(true, true)
  await reconcile(f.row)
  assert.deepEqual(f.events, ['head:new', 'head:old', 'delete:old', 'head:old'])
})
