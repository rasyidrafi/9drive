import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { File, MediaJob } from '@prisma/client'
import { Readable } from 'node:stream'
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { taskFor, enqueueInTransaction, runMediaQueueBatch } = require('../src/modules/media/queue.js') as typeof import('../src/modules/media/queue.js')
const { commitGoogleSession } = require('../src/modules/uploads/google-session.js') as typeof import('../src/modules/uploads/google-session.js')
const { receiveS3Session, recoverS3Session } = require('../src/modules/uploads/s3-session.js') as typeof import('../src/modules/uploads/s3-session.js')
const { syncGoogleAppFolderFiles } = require('../src/modules/google/google.service.js') as typeof import('../src/modules/google/google.service.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { google } = require('../src/modules/google/google-sdk.js') as typeof import('../src/modules/google/google-sdk.js')

function file(id = 'file', fields: Partial<File> = {}): File {
  return {
    id, userId: 'owner', connectedAccountId: 'account', folderId: null, localPlacement: false, providerMissing: false, provider: 'google_drive', providerFileId: `provider-${id}`,
    name: 'picture.jpg', mimeType: 'image/jpeg', sizeBytes: 100n, checksum: 'md5-before', status: 'active', starred: false,
    originalSha256: null, originalSizeBytes: null, contentSha256: null,
    pendingSha256: null, verifyAfter: null,
    compressedVersion: null, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null,
    capturedAt: null, galleryAt: new Date(0), animationDelaysMs: null, mediaIndexedAt: null, uploadedAt: null, aiAutomationProcessedAt: null,
    mediaWidth: null, mediaHeight: null,
    createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null, ...fields,
  }
}

function replace(target: object, name: string, implementation: Function) {
  const original = Reflect.get(target, name)
  Reflect.set(target, name, implementation)
  onTestFinished(() => { Reflect.set(target, name, original) })
}

function memoryDb() {
  const jobs = new Map<string, MediaJob>()
  const policies = new Map<string, any>()
  let failFile: string | null = null
  let clock = 1
  let nextId = 1
  const key = (x: { fileId: string; task: string; sourceVersion: string; profileVersion: number }) => JSON.stringify([x.fileId, x.task, x.sourceVersion, x.profileVersion])
  const find = (where: any) => where.id ? [...jobs.values()].find(row => row.id === where.id) : jobs.get(key(where.fileId_task_sourceVersion_profileVersion))
  const db = {
    $queryRaw: async (sql: TemplateStringsArray, fileId: string, task: string, sourceVersion: string, profileVersion: number) => {
      assert.match(sql.join('?'), /FOR UPDATE/)
      const row = jobs.get(key({ fileId, task, sourceVersion, profileVersion }))
      return row ? [{ ...row }] : []
    },
    user: { findUnique: async () => ({ status: 'active' }) },
    compressionPolicy: { findUnique: async () => null },
    mediaPolicy: { findUnique: async ({ where }: any) => policies.get(where.userId) ?? null },
    mediaJob: {
      createMany: async ({ data }: any) => {
        const input = data[0]
        if (input.fileId === failFile) throw new Error('injected database failure')
        const k = key(input)
        if (!jobs.has(k)) jobs.set(k, {
          ...input, id: `job-${nextId++}`, status: 'queued', attempt: 0, availableAt: new Date(0), workerId: null,
          leaseHash: null, leaseExpiresAt: null, errorCode: null, outputKey: null, outputBytes: null,
          createdAt: new Date(0), updatedAt: new Date(clock++),
        })
        return { count: 1 }
      },
      findUniqueOrThrow: async ({ where }: any) => {
        const row = find(where)
        if (!row) throw new Error('missing job')
        return { ...row }
      },
      findUnique: async ({ where }: any) => { const row = find(where); return row ? { ...row } : null },
      updateMany: async ({ where, data }: any) => {
        const row = find(where)
        if (!row || (where.status !== undefined && row.status !== where.status) ||
          (where.outputKey !== undefined && row.outputKey !== where.outputKey) ||
          (where.errorCode !== undefined && row.errorCode !== where.errorCode) ||
          (where.updatedAt !== undefined && row.updatedAt.getTime() !== where.updatedAt.getTime()) ||
          (where.priority?.lt !== undefined && row.priority >= where.priority.lt)) return { count: 0 }
        Object.assign(row, data, { updatedAt: new Date(clock++) })
        return { count: 1 }
      },
    },
  }
  return { db, jobs, policies, setFailure: (id: string | null) => { failFile = id } }
}

test('content identity ignores metadata but changes for owner, provider, content, and profile inputs', () => {
  const original = file()
  const version = sourceVersion(original)
  assert.match(version, /^[0-9a-f]{64}$/)
  assert.equal(sourceVersion(file('file', { name: 'renamed', folderId: 'other', starred: true, capturedAt: new Date(), updatedAt: new Date() })), version)
  for (const change of [
    { userId: 'another' }, { id: 'another' }, { connectedAccountId: 'other' }, { providerFileId: 'other' },
    { provider: 's3' }, { checksum: 'same-size-replacement' }, { sizeBytes: 101n }, { mimeType: 'image/png' },
  ]) assert.notEqual(sourceVersion({ ...original, ...change }), version)
  assert.equal(sourceVersion({ ...original, mimeType: 'IMAGE/JPEG' }), version)
})

test('supported tasks match the media profile; arbitrary image and SVG are rejected', () => {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif']) assert.equal(taskFor(mime), 'image.thumbnail')
  for (const mime of ['VIDEO/MP4', 'video/quicktime', 'video/webm']) assert.equal(taskFor(mime), 'video.thumbnail')
  for (const mime of ['image/svg+xml', 'image/tiff', 'video/avi', 'application/octet-stream']) assert.equal(taskFor(mime), null)
})

test('enqueue is idempotent, promotes only queued work, respects policy, and repairs only the observed completion', async () => {
  const { db, jobs, policies } = memoryDb()
  const tx = db as any
  const photo = file()
  await Promise.all(Array.from({ length: 12 }, () => enqueueInTransaction(tx, { file: photo, priority: 10 })))
  assert.equal(jobs.size, 1)
  await enqueueInTransaction(tx, { file: photo, priority: 50 })
  await enqueueInTransaction(tx, { file: photo, priority: 10 })
  const job = [...jobs.values()][0]
  assert.equal(job.priority, 50)

  job.status = 'leased'
  await enqueueInTransaction(tx, { file: photo, priority: 100 })
  assert.equal(job.status, 'leased')
  assert.equal(job.priority, 50)

  job.status = 'completed'
  job.outputKey = 'new-output'
  job.outputBytes = 123
  job.updatedAt = new Date(500)
  await enqueueInTransaction(tx, { file: photo, priority: 100, repair: { outputKey: 'old-output', updatedAt: new Date(499) } })
  assert.equal(job.status, 'completed', 'a stale missing-output observation cannot discard a newer publication')
  assert.equal(job.outputKey, 'new-output')
  await enqueueInTransaction(tx, { file: photo, priority: 100, repair: { outputKey: 'new-output', updatedAt: new Date(500) } })
  assert.equal(job.status, 'queued')
  assert.equal(job.priority, 100)
  assert.equal(job.attempt, 0)
  assert.equal(job.outputKey, null)
  assert.equal(job.outputBytes, null)
  job.status = 'failed'
  await enqueueInTransaction(tx, { file: photo, priority: 100, repair: { outputKey: null, updatedAt: job.updatedAt } })
  assert.equal(job.status, 'failed', 'exhausted jobs need explicit retry')

  policies.set('other', { imageEnabled: false, videoEnabled: true })
  assert.equal(await enqueueInTransaction(tx, { file: file('other', { userId: 'other' }), priority: 50 }), null)
  assert.equal(await enqueueInTransaction(tx, { file: file('deleted', { status: 'deleted' }), priority: 50 }), null)
  assert.equal(await enqueueInTransaction(tx, { file: file('svg', { mimeType: 'image/svg+xml' }), priority: 50 }), null)
  assert.equal(jobs.size, 1)
})

test('backfill checkpoints bounded pages, resumes after failures, and does not let one owner starve another', async () => {
  const { db, jobs, policies, setFailure } = memoryDb()
  policies.set('a', { userId: 'a', backfillActive: true, backfillCursor: null })
  policies.set('b', { userId: 'b', backfillActive: true, backfillCursor: null })
  const allFiles = [
    ...Array.from({ length: 105 }, (_, n) => file(`a-${String(n).padStart(3, '0')}`, { userId: 'a' })),
    file('b-000', { userId: 'b' }),
  ]
  replace(prisma, '$transaction', async (run: Function) => run(db))
  replace(prisma.mediaPolicy, 'findMany', async ({ where, take }: any) => [...policies.values()]
    .filter(row => row.backfillActive && (!where.userId?.gt || row.userId > where.userId.gt))
    .sort((a, b) => a.userId.localeCompare(b.userId)).slice(0, take).map(({ userId, backfillCursor }) => ({ userId, backfillCursor })))
  replace(prisma.mediaPolicy, 'updateMany', async ({ where, data }: any) => {
    const row = policies.get(where.userId)
    if (!row || !row.backfillActive || row.backfillCursor !== where.backfillCursor) return { count: 0 }
    Object.assign(row, data)
    return { count: 1 }
  })
  replace(prisma.file, 'findMany', async ({ where, take }: any) => allFiles
    .filter(row => row.userId === where.userId && row.status === 'active' && (!where.id?.gt || row.id > where.id.gt))
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, take))
  await db.mediaJob.createMany({ data: [{ fileId: allFiles[0].id, userId: 'a', task: 'image.thumbnail',
    sourceVersion: sourceVersion(allFiles[0]), profileVersion: 999, priority: 10 }] })
  const published = [...jobs.values()][0]
  Object.assign(published, { status: 'completed', outputKey: 'immutable.webp' })
  replace(prisma.mediaJob, 'findMany', async ({ where }: any) => [...jobs.values()].filter(row =>
    row.userId === where.userId && where.fileId.in.includes(row.fileId) && row.status === 'completed' && row.outputKey !== null))
  replace(console, 'warn', () => undefined)
  setFailure('a-020')
  await runMediaQueueBatch()
  assert.equal(policies.get('a').backfillCursor, null)
  assert.equal(policies.get('a').backfillActive, true)
  assert.equal(policies.get('b').backfillActive, false)
  assert.equal(jobs.size, 21, 'already committed jobs and the other owner survive a page failure')
  setFailure(null)
  for (let n = 0; n < 10 && policies.get('a').backfillActive; n++) await runMediaQueueBatch()
  assert.equal(policies.get('a').backfillActive, false)
  assert.equal(policies.get('a').backfillCursor, 'a-104')
  assert.equal(jobs.size, 106)
  assert.equal([...jobs.values()].filter(row => row.fileId === published.fileId).length, 1)
  assert.equal(published.outputKey, 'immutable.webp')
  assert.ok([...jobs.values()].every(row => row.priority === 10))
})

test('Google upload publishes its automatic job in the same transaction and retries after failure', async () => {
  const { db, jobs, setFailure } = memoryDb()
  let committed: File | null = null
  const session = { id: 'session', userId: 'owner', folderId: null, fileName: 'picture.jpg', mimeType: 'image/jpeg', sizeBytes: 100n, status: 'google_busy', s3UpdatedAt: new Date() }
  replace(prisma, '$transaction', async (run: Function) => {
    let pending: File | null = null
    const tx = {
      ...db,
      uploadSession: { updateMany: async () => ({ count: committed ? 0 : 1 }) },
      file: {
        findFirst: async () => committed,
        create: async ({ data }: any) => { pending = file('new-file', { ...data, status: 'active', deletedAt: null }); return pending },
      },
    }
    const result = await run(tx)
    if (pending) committed = pending
    return result
  })
  setFailure('new-file')
  await assert.rejects(commitGoogleSession(session as any, { accountId: 'account', response: Response.json({ id: 'provider', md5Checksum: 'new-md5' }) }), /injected/)
  assert.equal(committed, null)
  assert.equal(jobs.size, 0)
  setFailure(null)
  await commitGoogleSession(session as any, { accountId: 'account', response: Response.json({ id: 'provider', md5Checksum: 'new-md5' }) })
  assert.ok(committed)
  assert.equal(jobs.size, 1)
  assert.equal([...jobs.values()][0].priority, 50)
  assert.equal([...jobs.values()][0].sourceVersion, sourceVersion(committed!))
})

test('S3 upload commits a video job atomically and can retry a failed queue write', async () => {
  const { db, jobs, setFailure } = memoryDb()
  const secret = encryptText('fixture')
  const session = { id: 's3-id', userId: 'owner', targetConnectedAccountId: 'account', sizeBytes: 6n,
    fileName: 'video.mp4', mimeType: 'video/mp4', folderId: null, status: 's3_ready', s3UpdatedAt: null as Date | null }
  let row = { ...session }
  let committed: File | null = null
  let puts = 0
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    connectedAccountId: 'account', bucket: 'bucket', prefix: 'drive', quotaBytes: null, region: 'us-east-1', accessKeyIdEncrypted: secret, secretAccessKeyEncrypted: secret,
  }))
  replace(prisma.auditLog, 'create', async () => ({}))
  replace(prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    if (row.status !== where.status || row.s3UpdatedAt?.getTime() !== where.s3UpdatedAt?.getTime()) return { count: 0 }
    row = { ...row, ...data }
    return { count: 1 }
  })
  replace(prisma, '$transaction', async (run: Function) => {
    let pending: File | null = null
    let next = row
    const result = await run({
      ...db,
      storageAccount: { updateMany: async () => ({ count: 1 }) },
      file: { create: async ({ data }: any) => { pending = file('s3-id', { ...data, checksum: null, status: 'active', deletedAt: null }); return pending } },
      uploadSession: { updateMany: async ({ where, data }: any) => {
        if (next.status !== where.status || next.s3UpdatedAt?.getTime() !== where.s3UpdatedAt?.getTime()) return { count: 0 }
        next = { ...next, ...data }; return { count: 1 }
      } },
    })
    if (pending) committed = pending
    row = next
    return result
  })
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: PutObjectCommand | HeadObjectCommand) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 6, ContentType: 'video/mp4', Metadata: { '9drive-upload-session': 's3-id' } }
    assert.ok(command instanceof PutObjectCommand)
    puts++
    for await (const _chunk of command.input.Body as Readable) { /* drain */ }
    return {}
  })
  const request = () => Object.assign(Readable.from([Buffer.from('sample')]), { headers: { 'content-length': '6' } })
  setFailure('s3-id')
  await assert.rejects(receiveS3Session(request() as any, { session: session as any, accountId: 'account' }), /injected/)
  assert.equal(row.status, 's3_sending')
  assert.equal(committed, null)
  assert.equal(jobs.size, 0)
  setFailure(null)
  assert.equal(await recoverS3Session(row as any, false), 'completed')
  assert.equal(puts, 1)
  assert.equal(row.status, 'completed')
  assert.ok(committed)
  assert.equal([...jobs.values()][0].task, 'video.thumbnail')
  assert.equal([...jobs.values()][0].priority, 50)
})

test('Google import reconciles provider content without undoing local moves or trash', async () => {
  const { db, jobs } = memoryDb()
  const secret = encryptText('fixture')
  const captured = new Date('2020-01-01T00:00:00Z')
  const previous = file('existing', {
    providerFileId: 'existing', checksum: 'old-md5', capturedAt: captured, mediaIndexedAt: captured,
    mediaWidth: 800, mediaHeight: 600,
  })
  const oldVersion = sourceVersion(previous)
  const records = new Map<string, File>([
    ['existing', previous],
    ['unknown', file('unknown', { providerFileId: 'unknown', checksum: null, capturedAt: captured, mediaIndexedAt: captured })],
  ])
  const remote = [
    { id: 'existing', name: 'existing.jpg', mimeType: 'image/jpeg', size: '100', parents: ['root'], md5Checksum: 'new-md5' },
    { id: 'unknown', name: 'unknown.jpg', mimeType: 'image/jpeg', size: '100', parents: ['root'], md5Checksum: 'first-md5' },
    { id: 'new', name: 'new.jpg', mimeType: 'image/jpeg', size: '100', parents: ['root'], md5Checksum: 'new-file-md5' },
  ]
  const account = { id: 'account', userId: 'owner', provider: 'google_drive', status: 'connected', providerConfigId: 'config',
    accessTokenEncrypted: secret, refreshTokenEncrypted: secret, tokenExpiresAt: new Date(Date.now() + 3_600_000) }
  const virtual = { id: 'virtual', deletedAt: null as Date | null }
  const physical = { id: 'physical', providerFolderId: 'drive-folder' }
  replace(prisma.compressionObject, 'findMany', async () => [])
  replace(prisma.connectedAccount, 'findFirstOrThrow', async () => account)
  replace(prisma.connectedAccount, 'findUniqueOrThrow', async () => { throw new Error('quota is independent') })
  replace(prisma.providerConfig, 'findUniqueOrThrow', async () => ({ clientIdEncrypted: secret, clientSecretEncrypted: secret, redirectUri: 'http://localhost' }))
  replace(prisma.folder, 'findMany', async () => [physical])
  replace(prisma.folder, 'findFirstOrThrow', async () => virtual)
  replace(prisma.auditLog, 'create', async () => ({}))
  replace(prisma.file, 'findMany', async ({ where }: any) => [...records.values()]
    .filter(row => (!where.id || where.id.in.includes(row.id)) && (!where.status || where.status === row.status))
    .map(row => ({ ...row, connectedAccount: account, folder: row.folderId === virtual.id ? virtual : null })))
  const update = async ({ where, data }: any) => {
    const row = records.get(where.id)!
    for (const [field, value] of Object.entries(where)) assert.deepEqual(row[field as keyof File], value)
    Object.assign(row, data)
    return { ...row }
  }
  replace(prisma.file, 'update', update)
  replace(prisma.file, 'updateMany', async ({ where, data }: any) => {
    const matching = [...records.values()].filter(row => row.userId === where.userId && row.status === where.status &&
      (where.id ? where.id.in.includes(row.id) : where.OR.some((key: File) => key.id === row.id && key.providerFileId === row.providerFileId && key.updatedAt === row.updatedAt)))
    for (const row of matching) Object.assign(row, data)
    return { count: matching.length }
  })
  replace(google, 'drive', () => ({ files: {
    list: async ({ fields }: any) => fields === 'files(id,name)'
      ? { data: { files: [{ id: 'root' }] } }
      : (assert.match(fields, /md5Checksum/), { data: { files: remote } }),
    get: async ({ fileId }: any) => ({ data: { parents: remote.find(row => row.id === fileId)?.parents } }),
    update: async ({ fileId, addParents, removeParents }: any) => {
      assert.equal(addParents, 'root')
      assert.equal(removeParents, 'drive-folder')
      remote.find(row => row.id === fileId)!.parents = [addParents]
    },
  } }))
  replace(prisma, '$transaction', async (run: Function) => run({
    aiCanonicalPreview: { deleteMany: async ({ where }: any) => {
      assert.equal(where.userId, 'owner')
      const ids = typeof where.fileId === 'string' ? [where.fileId] : where.fileId.in
      for (const id of ids) assert.ok(records.has(id))
      return { count: 0 }
    } },
    mediaJob: { ...db.mediaJob, deleteMany: async ({ where }: any) => {
      for (const [key, job] of jobs) {
        if (job.fileId === where.fileId && job.userId === where.userId && job.sourceVersion !== where.sourceVersion.not) jobs.delete(key)
      }
    } },
    mediaPolicy: db.mediaPolicy,
    $queryRaw: db.$queryRaw,
    file: {
      create: async ({ data }: any) => {
        const row = file(data.providerFileId, { ...data, deletedAt: null })
        records.set(row.id, row)
        return row
      },
      update,
      updateMany: prisma.file.updateMany,
    },
  }))

  const result = await syncGoogleAppFolderFiles('account', 'owner')
  assert.equal(result.created, 1)
  assert.equal(result.updated, 2)
  assert.equal(result.contentChanged, true)
  assert.equal(records.get('existing')!.checksum, 'new-md5')
  assert.notEqual(sourceVersion(records.get('existing')!), oldVersion)
  assert.equal(records.get('existing')!.capturedAt, null)
  assert.deepEqual([records.get('existing')!.mediaWidth, records.get('existing')!.mediaHeight], [null, null])
  assert.equal(records.get('unknown')!.checksum, 'first-md5')
  assert.deepEqual(records.get('unknown')!.capturedAt, captured)
  assert.equal(jobs.size, 3)
  const { fileRouter } = require('../src/modules/files/file.routes.js')
  const { publicRouter } = require('../src/modules/public/public.routes.js')
  const handler = (router: any, path: string, method: string) => router.stack.find((layer: any) => layer.route?.path === path && layer.route.methods[method]).route.stack.at(-1).handle
  const row = records.get('existing')!
  const sync = () => syncGoogleAppFolderFiles('account', 'owner')
  const request = (path: string, method: string, body: object) => handler(fileRouter, path, method)({ user: { id: 'owner' }, body }, { json: (x: unknown) => x }, (error: unknown) => { throw error })
  const lookup = async () => {
    try {
      return await handler(publicRouter, '/files/:token', 'get')(
        { params: { token: 'fixture' } },
        { json: (x: unknown) => x },
        (error: { code: string }) => error.code,
      )
    } catch (error) {
      return (error as { code?: string }).code
    }
  }
  replace(prisma.fileShare, 'findFirst', async ({ where }: any) => {
    assert.equal(where.enabled, true)
    return { file: row }
  })
  const fileIds = [row.id]
  remote[0].parents = ['drive-folder']
  await sync()
  assert.equal(row.folderId, physical.id, 'discovered placement follows the provider parent')
  assert.equal((await request('/batch', 'patch', { fileIds, folderId: virtual.id })).moved, 1)
  for (let scan = 0; scan < 2; scan++) {
    assert.equal((await sync()).updated, 0)
    assert.equal(row.folderId, virtual.id)
  }
  remote[0].name = 'renamed.jpg'
  assert.equal((await sync()).contentChanged, false)
  assert.equal(row.name, 'renamed.jpg')
  assert.equal(row.folderId, virtual.id)
  assert.equal(jobs.size, 3, 'a metadata-only import does not generate new work')
  assert.equal((await lookup()).file.id, row.id)
  assert.equal((await request('/batch', 'delete', { fileIds })).deleted, 1)
  const trashedAt = row.deletedAt
  assert.ok(trashedAt)
  assert.equal(await lookup(), 'SHARED_FILE_NOT_FOUND')
  assert.equal((await sync()).updated, 0)
  assert.equal(row.status, 'deleted')
  assert.equal(row.deletedAt, trashedAt)
  assert.equal(await lookup(), 'SHARED_FILE_NOT_FOUND')
  assert.equal((await request('/batch/restore', 'post', { fileIds })).restored, 1)
  assert.equal(row.folderId, virtual.id)
  assert.equal((await lookup()).file.id, row.id)

  assert.equal((await request('/batch', 'patch', { fileIds, folderId: null })).moved, 1)
  await sync()
  assert.equal(row.folderId, null, 'an explicit move to root overrides a physical parent')
  await request('/batch', 'patch', { fileIds, folderId: virtual.id })
  await request('/batch', 'delete', { fileIds })
  virtual.deletedAt = new Date()
  assert.equal((await request('/batch/restore', 'post', { fileIds })).restored, 1)
  await sync()
  assert.equal(row.folderId, null, 'restore from a deleted folder returns to root')

  const [missing] = remote.splice(0, 1)
  assert.equal((await sync()).deleted, 1)
  assert.equal(row.providerMissing, true)
  assert.equal(await lookup(), 'SHARED_FILE_NOT_FOUND')
  remote.unshift(missing)
  assert.equal((await sync()).updated, 1)
  assert.equal(row.providerMissing, false)
  assert.equal(row.deletedAt, null)
  assert.equal((await lookup()).file.id, row.id)

  remote[0].md5Checksum = 'replacement-md5'
  await syncGoogleAppFolderFiles('account', 'owner')
  assert.equal(jobs.size, 3, 'same-size replacements retire the stale job')
  assert.ok([...jobs.values()].some(job => job.sourceVersion === sourceVersion(records.get('existing')!)))
})

afterEach(() => { mock.restore() })
