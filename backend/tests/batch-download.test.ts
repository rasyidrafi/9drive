import { verifiedHeads } from './artifact-delivery-fixture.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Response } from 'express'
import type { AuthRequest } from '../src/middleware/auth.middleware.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

test('batch enqueues owned files once and returns only a signed completed archive', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { downloadBatchFiles } = await import('../src/modules/files/file-route-batch-download.js')
  const restore: Array<() => void> = []
  let etag = '"verified"'
  await verifiedHeads(() => ({ bytes: 128, mime: 'application/zip', etag }))
  replace(prisma, '$transaction', async (run: any) => await run(prisma))
  replace(prisma.file, 'updateMany', async () => ({ count: 0 }))
  const rows = [{ id: 'one', userId: 'owner', connectedAccountId: 'account', connectedAccount: {}, provider: 's3', providerFileId: 'object', sizeBytes: 12n, checksum: 'etag', contentSha256: 'a'.repeat(64), name: 'one.txt', mimeType: 'text/plain' }]
  function replace(object: object, key: string, value: unknown) {
    const original = Reflect.get(object, key)
    Reflect.set(object, key, value)
    restore.push(() => { Reflect.set(object, key, original) })
  }
  onTestFinished(() => { for (const fn of restore) fn() })
  replace(prisma.file, 'findMany', async ({ where }: { where: { userId: string; deletedAt: null } }) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.deletedAt, null)
    return rows
  })
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true, accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test') }))
  const id = crypto.randomUUID()
  let saved: any
  replace(prisma.archiveJob, 'create', async ({ data }: any) => {
    saved = { ...data, id, status: 'queued' }
    return saved
  })
  replace(prisma.archiveJob, 'findFirst', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.id, id)
    return { ...saved, status: 'ready', verifiedEtag: '"verified"', verifiedVersion: null, digest: 'f'.repeat(64), outputBytes: 128n }
  })
  let payload: any
  const res = { set() { return this }, json(value: unknown) { payload = value; return this } } as unknown as Response
  const req = { body: { fileIds: ['one', 'one'] }, user: { id: 'owner', sessionId: 'session' } } as AuthRequest
  await downloadBatchFiles(req, res)
  assert.deepEqual({ ...payload }, { archiveId: id, status: 'queued' })
  assert.equal(saved.sources.length, 1)
  req.body.fileIds.push('missing')
  await assert.rejects(downloadBatchFiles(req, res), { code: 'FILES_NOT_FOUND' })
  req.body = { archiveId: id }
  await downloadBatchFiles(req, res)
  const target = new URL(payload.url)
  assert.equal(target.protocol, 'https:')
  assert.ok(target.pathname.includes(`.9drive-private/archives/${id}/`))
  assert.ok(target.searchParams.has('X-Amz-Signature'))
  etag = '"replacement"'
  await assert.rejects(downloadBatchFiles(req, res), { code: 'ARTIFACT_MISMATCH' })
  rows.length = 0
  await assert.rejects(downloadBatchFiles(req, res), { code: 'ARCHIVE_UNAVAILABLE' })
})
