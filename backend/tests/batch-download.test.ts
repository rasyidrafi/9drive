import { verifiedHeads } from './artifact-delivery-fixture.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { ArchiveJob, File, Prisma } from '@prisma/client'
import type { Response } from 'express'
import type { AuthRequest } from '../src/middleware/auth.middleware.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

function replace(object: object, key: string, value: unknown) {
  const original = Reflect.get(object, key)
  Reflect.set(object, key, value)
  onTestFinished(() => { Reflect.set(object, key, original) })
}

test('batch enqueues owned files once and returns only a signed completed archive', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { downloadBatchFiles } = await import('../src/modules/files/file-route-batch-download.js')
  let etag = '"verified"'
  await verifiedHeads(() => ({ bytes: 128, mime: 'application/zip', etag }))
  replace(prisma, '$transaction', async (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => await run(prisma))
  replace(prisma, '$queryRaw', async () => [{ id: 'owner' }])
  replace(prisma.file, 'updateMany', async () => ({ count: 0 }))
  const rows = [{ id: 'one', userId: 'owner', connectedAccountId: 'account', connectedAccount: {}, provider: 's3', providerFileId: 'object', sizeBytes: 12n, checksum: 'etag', contentSha256: 'a'.repeat(64), name: 'one.txt', mimeType: 'text/plain' }]
  replace(prisma.file, 'findMany', async ({ where }: { where: { userId: string; deletedAt: null } }) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.deletedAt, null)
    return rows
  })
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true, accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test') }))
  const id = crypto.randomUUID()
  let saved: any
  replace(prisma.archiveJob, 'findMany', async () => saved ? [saved] : [])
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
  const original = saved
  await downloadBatchFiles(req, res)
  assert.ok(saved === original)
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

test('archive admission bounds outstanding intent per destination account and reuses jobs at capacity', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { enqueueArchive } = await import('../src/modules/archive/metadata.js')
  const rows: Partial<File>[] = []
  let jobs: ArchiveJob[] = []
  let locked = false
  let verificationRequests = 0
  replace(prisma, '$transaction', async (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    try { return await run(prisma) } finally { locked = false }
  })
  replace(prisma, '$queryRaw', async (sql: TemplateStringsArray, userId: string) => {
    assert.equal(userId, 'owner')
    assert.match(sql.join('?'), /FOR UPDATE/)
    locked = true
    return [{ id: userId }]
  })
  replace(prisma.file, 'findMany', async ({ where }: { where: { id: { in: string[] } } }) => rows.filter(row => where.id.in.includes(row.id!)))
  replace(prisma.file, 'updateMany', async () => { verificationRequests++; return { count: 0 } })
  replace(prisma.archiveJob, 'findMany', async ({ where, take }: { where: { accountId: string; userId: string }; take: number }) => {
    assert.ok(locked)
    return jobs.filter(job => job.accountId === where.accountId && job.userId === where.userId).slice(0, take)
  })
  replace(prisma.archiveJob, 'create', async ({ data }: { data: Pick<ArchiveJob, 'userId' | 'sources' | 'accountId' | 'totalBytes' | 'expiresAt'> }) => {
    assert.ok(locked)
    const job: ArchiveJob = { ...data, id: crypto.randomUUID(), status: 'queued', attempts: 0, availableAt: new Date(),
      digest: null, outputBytes: null, leaseHash: null, leaseUntil: null,
      verifiedEtag: null, verifiedVersion: null, verifiedModifiedAt: null }
    jobs.push(job)
    return job
  })
  function add(id: string, connectedAccountId: string, sizeBytes: bigint) {
    const row = { id, connectedAccountId, sizeBytes, userId: 'owner', provider: 's3', providerFileId: id,
      contentSha256: null as string | null, mimeType: 'text/plain', name: `${id}.txt` }
    rows.push(row)
    return row
  }
  const first = add('first', 'account', 4_000_000_000n)
  add('second', 'account', 4_000_000_000n)
  add('third', 'account', 1_000_000_000n)
  add('elsewhere', 'other', 1_000_000_000n)
  const original = await enqueueArchive('owner', ['first'])
  first.contentSha256 = 'a'.repeat(64)
  const interrupted = await enqueueArchive('owner', ['second'])
  interrupted.status = 'failed'
  interrupted.expiresAt = new Date(0)
  interrupted.outputBytes = 4_000_000_100n
  assert.equal((await enqueueArchive('owner', ['first', 'first'])).id, original.id)
  await assert.rejects(enqueueArchive('owner', ['third']), { code: 'ARCHIVE_QUEUE_FULL' })
  await enqueueArchive('owner', ['elsewhere'])
  assert.equal(verificationRequests, 3)

  jobs = []
  for (let i = 0; i < 8; i++) {
    await enqueueArchive('owner', [add(`small-${i}`, 'account', 1n).id])
  }
  await assert.rejects(enqueueArchive('owner', [add('overflow', 'account', 1n).id]), { code: 'ARCHIVE_QUEUE_FULL' })
  assert.equal((await enqueueArchive('owner', ['small-0'])).id, jobs[0]?.id)
})

test('an indexed archive input checks only the selected owned source and its snapshot', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { archiveSource } = await import('../src/modules/archive/metadata.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const file = { id: 'last', connectedAccountId: 'account', sizeBytes: 1n, userId: 'owner', provider: 's3',
    providerFileId: 'object', contentSha256: 'ab'.repeat(32), checksum: 'etag', mimeType: 'text/plain', name: 'last.txt' }
  const sources = Array.from({ length: 99 }, (_, index) => ({ id: `other-${index}`, name: 'other.txt', version: 'other', digest: null }))
  const job = { userId: 'owner', sources: [...sources, { id: file.id, name: file.name, version: sourceVersion(file), digest: file.contentSha256 }] }
  let lookups = 0
  replace(prisma.file, 'findMany', async () => assert.fail('Indexed input must not reload the complete selection'))
  replace(prisma.file, 'findFirst', async ({ where }: { where: Prisma.FileWhereInput }) => {
    lookups++
    assert.deepEqual(where, { id: file.id, userId: 'owner', status: 'active', deletedAt: null, provider: 's3',
      user: { status: 'active' }, connectedAccount: { userId: 'owner', status: 'connected' } })
    return file
  })
  assert.equal((await archiveSource(job, 99)).id, file.id)
  await assert.rejects(archiveSource(job, 100), { code: 'ARCHIVE_UNAVAILABLE' })
  assert.equal(lookups, 1)
  file.contentSha256 = 'cd'.repeat(32)
  await assert.rejects(archiveSource(job, 99), { code: 'ARCHIVE_UNAVAILABLE' })
})
