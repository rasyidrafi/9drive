import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = await import('../src/config/prisma.js')
const bytes = Buffer.from('0123456789')

function s3File(overrides: Record<string, unknown> = {}) {
  return {
    id: 'file-1',
    userId: 'owner',
    connectedAccountId: 'account',
    provider: 's3',
    providerFileId: 'drive/owner/file-1/source.mp4',
    name: 'source.mp4',
    mimeType: 'video/mp4',
    sizeBytes: BigInt(bytes.length),
    checksum: null,
    status: 'active',
    deletedAt: null,
    connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected' },
    ...overrides,
  } as any
}


test('source inspection propagates cancellation to provider HEAD and rejects before late data', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const file = s3File({ checksum: 'ABC' })
  const controller = new AbortController()
  let providerSignal: AbortSignal | undefined
  let resolveInspect: ((value: unknown) => void) | undefined
  const store = {
    inspect: (_file: unknown, target: { id: string; signal?: AbortSignal }) => {
      providerSignal = target.signal
      return new Promise((resolve) => { resolveInspect = resolve })
    },
  }
  const pending = inspectVersion(file, {
    total: file.sizeBytes, length: file.sizeBytes, signal: controller.signal, store: store as never,
  })
  while (providerSignal === undefined) await Promise.resolve()
  const reason = new Error('inspection cancelled')
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  assert.equal(providerSignal.aborted, true)
  resolveInspect?.({ id: file.providerFileId, size: file.sizeBytes, mimeType: file.mimeType, checksum: 'abc', etag: 'etag' })
  await Promise.resolve()
  await Promise.resolve()
})

test('source inspection rejects changed metadata', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const file = s3File({ checksum: 'ABC' })
  const info = { id: file.providerFileId, size: file.sizeBytes, mimeType: file.mimeType, checksum: 'abc', etag: 'etag' }
  const read = (value: typeof info | null) => inspectVersion(file, {
    total: file.sizeBytes, length: file.sizeBytes, signal: new AbortController().signal,
    store: { inspect: async () => value } as never,
  })
  assert.deepEqual(await read(info), info)
  for (const value of [null, { ...info, id: 'other' }, { ...info, size: 1n },
    { ...info, etag: '' }, { ...info, checksum: 'other' }, { ...info, mimeType: 'image/png' }]) {
    await assert.rejects(read(value), { code: 'RENDITION_SOURCE_CHANGED' })
  }
})

function publicationMock(row: Record<string, unknown>) {
  return async ({ where }: any) => {
    for (const [key, value] of Object.entries(where)) {
      const actual = row[key]
      if (actual instanceof Date) {
        if (!(value instanceof Date) || value.getTime() !== actual.getTime()) return null
      } else if (actual !== undefined && String(actual) !== String(value)) return null
    }
    return { id: 'job', outputEtag: row.outputEtag, outputModifiedAt: row.outputModifiedAt }
  }
}

test('a blank S3 checksum requires the exact published output and provider timestamp', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const file = s3File({ contentSha256: 'a'.repeat(64), checksum: '"known"' })
  file.compressedVersion = sourceVersion(file)
  const original = prisma.compressionJob.findFirst
  Reflect.set(prisma.compressionJob, 'findFirst', publicationMock({
    userId: file.userId, fileId: file.id, status: 'completed', objectId: file.providerFileId,
    sha256: file.contentSha256, outputBytes: file.sizeBytes, outputMime: file.mimeType,
    outputEtag: '"known"', outputModifiedAt: new Date(1234),
  }))
  onTestFinished(() => { Reflect.set(prisma.compressionJob, 'findFirst', original) })
  const read = (modifiedMs: number, etag = '""') => inspectVersion(file, { total: file.sizeBytes, length: file.sizeBytes,
    signal: AbortSignal.timeout(1000), store: { inspect: async () => ({ id: file.providerFileId, size: file.sizeBytes,
      mimeType: file.mimeType, checksum: etag, etag, modifiedMs }) } as never })
  assert.equal((await read(1234)).etag, '""')
  await assert.rejects(read(1235))
  await assert.rejects(read(1234, '"another"'))
  file.compressedVersion = null
  await assert.rejects(read(1234))
})

test('stale synthetic pins from gateway drift are accepted only with a content digest', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const digest = 'b'.repeat(64)
  // WHY: Production shapes observed 31 Dec: object modtime drifted seconds after the publication HEAD, changing the synthetic ETag for identical bytes.
  const read = (file: any, etag: string) => inspectVersion(file, {
    total: file.sizeBytes, length: file.sizeBytes, signal: AbortSignal.timeout(1000),
    store: { inspect: async () => ({ id: file.providerFileId, size: file.sizeBytes,
      mimeType: 'audio/webm', checksum: etag, etag, modifiedMs: 1798539610000 }) } as never,
  })
  const staleStrong = s3File({ contentSha256: digest, checksum: '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' })
  assert.equal((await read(staleStrong, '"ea313a61fe0f54ac5faac0d843d5a368"')).etag, '"ea313a61fe0f54ac5faac0d843d5a368"')
  const blankPin = s3File({ contentSha256: digest, checksum: '""' })
  assert.equal((await read(blankPin, '"cccccccccccccccccccccccccccccccc"')).etag, '"cccccccccccccccccccccccccccccccc"')
  const noDigest = s3File({ contentSha256: null, checksum: '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"' })
  await assert.rejects(read(noDigest, '"ea313a61fe0f54ac5faac0d843d5a368"'), { code: 'RENDITION_SOURCE_CHANGED' })
  const wrongDatedDigest = s3File({ contentSha256: 'a'.repeat(64), checksum: `modified:1798539606000:${'b'.repeat(64)}` })
  await assert.rejects(read(wrongDatedDigest, '"ea313a61fe0f54ac5faac0d843d5a368"'), { code: 'RENDITION_SOURCE_CHANGED' })
  await assert.rejects(read(staleStrong, '"another"'), { code: 'RENDITION_SOURCE_CHANGED' })
})

test('a dated file checksum matches a strong published ETag only for the same generation', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const digest = 'a'.repeat(64)
  // WHY: Filen can return a strong ETag at publication and "" on later HEADs.
  // The file then stores the dated pin while the job keeps the strong ETag.
  const file = s3File({ contentSha256: digest, checksum: `modified:1234:${digest}` })
  file.compressedVersion = sourceVersion(file)
  const original = prisma.compressionJob.findFirst
  const row = {
    userId: file.userId, fileId: file.id, status: 'completed', objectId: file.providerFileId,
    sha256: digest, outputBytes: file.sizeBytes, outputMime: file.mimeType,
    outputEtag: '"known"', outputModifiedAt: new Date(1234),
  }
  Reflect.set(prisma.compressionJob, 'findFirst', publicationMock(row))
  onTestFinished(() => { Reflect.set(prisma.compressionJob, 'findFirst', original) })
  const read = (modifiedMs: number, etag = '""', target: any = file) => inspectVersion(target, {
    total: target.sizeBytes, length: target.sizeBytes, signal: AbortSignal.timeout(1000),
    store: { inspect: async () => ({ id: target.providerFileId, size: target.sizeBytes,
      mimeType: target.mimeType, checksum: etag, etag, modifiedMs }) } as never })
  assert.equal((await read(1234)).etag, '""')
  await assert.rejects(read(1235))
  await assert.rejects(read(1234, '"another"'))
  const wrongDigest = s3File({ contentSha256: digest, checksum: `modified:1234:${'b'.repeat(64)}` })
  wrongDigest.compressedVersion = sourceVersion(wrongDigest)
  await assert.rejects(read(1234, '""', wrongDigest))
  Reflect.set(prisma.compressionJob, 'findFirst', publicationMock({ ...row, outputModifiedAt: new Date(9999) }))
  await assert.rejects(read(1234))
})
