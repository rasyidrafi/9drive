import { expect, mock, spyOn, test } from 'bun:test'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
let heads = 0
mock.module('../../src/modules/recovery/restrictions.js', () => ({
  requiresRecoveryPresentation: async () => false,
  assertOriginalPreviewAllowed: async () => {},
}))
const { prisma } = await import('../../src/config/prisma.js')
const { encryptText } = await import('../../src/utils/crypto.js')
const { resultSourceVersion } = await import('../../src/modules/ai/result-source.js')
const { leasedArtifact } = await import('../../src/modules/ai/input-service.js')

test('binds only a current completed thumbnail to the live classification lease', async () => {
  const worker = { id: 'worker', userId: 'owner', status: 'active', managedKey: null,
    processingGrants: null, compressionGrants: null, sessionHash: 'session', sessionExpiresAt: new Date(Date.now() + 60000),
    grants: [{ task: 'image.classification', modelId: 'model', modelRevision: 'rev' }], user: { status: 'active', role: 'admin' } }
  const file = { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'original',
    mimeType: 'image/png', sizeBytes: 5n, checksum: null, compressedVersion: null, status: 'active', deletedAt: null,
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null, updatedAt: new Date(),
    connectedAccount: { userId: 'owner', status: 'connected' } }
  const job = { id: 'job', userId: 'owner', fileId: 'file', task: 'image.classification', modelId: 'model', modelRevision: 'rev',
    executionModelId: 'model', executionModelRevision: 'rev', profileId: null, scopeEpoch: null, attempt: 1,
    sourceVersion: resultSourceVersion(file as never), status: 'leased', automaticRevoked: false, workerId: 'worker',
    leaseHash: 'lease', leaseExpiresAt: new Date(Date.now() + 60000), file, worker }
  const digest = 'a'.repeat(64)
  const encrypted = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    region: 'us-east-1', endpoint: 'https://storage.example.test', forcePathStyle: true, bucket: 'fixtures',
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted,
  }))
  Reflect.set(prisma.privateArtifact, 'findFirst', async ({ where }: any) => ({
    objectKey: where.objectKey, verifiedEtag: '"current"', verifiedVersion: null,
  }))
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown) => {
    expect(command).toBeInstanceOf(HeadObjectCommand)
    heads++
    return { ETag: '"current"', ContentLength: 32, ContentType: 'image/webp', ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64'), $metadata: { httpStatusCode: 200 } }
  }) as typeof S3Client.prototype.send)
  const thumbnail = { id: 'thumbnail', outputKey: `.9drive-private/thumb/thumbnail/${'d'.repeat(64)}/${digest}.webp`, outputBytes: 32 }
  let calls = 0
  let binding: any
  Reflect.set(prisma.aiJob, 'findFirst', async () => { calls++; return job })
  Reflect.set(prisma.aiJob, 'updateMany', async (args: unknown) => { binding = args; return { count: 1 } })
  Reflect.set(prisma.mediaJob, 'findFirst', async ({ where }: any) => {
    expect(where.fileId).toBe('file')
    expect(where.userId).toBe('owner')
    expect(where.status).toBe('completed')
    return thumbnail
  })
  const request = { worker: worker as never, id: 'job', leaseHash: 'lease', signal: new AbortController().signal }
  const result = await leasedArtifact(request)
  expect(result?.frames).toHaveLength(1)
  const delivered = result!.frames[0]!
  const url = new URL(delivered.url)
  expect(url.protocol).toBe('https:')
  expect(url.hostname).toBe('storage.example.test')
  expect(url.pathname).toContain(thumbnail.outputKey)
  expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/)
  expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(45)
  expect({ bytes: delivered.bytes, sha256: delivered.sha256, mimeType: delivered.mimeType }).toEqual({ bytes: 32, sha256: digest, mimeType: 'image/webp' })
  expect(binding.where.leaseHash).toBe('lease')
  expect(binding.where.attempt).toBe(1)
  expect(binding.data.frameDigests).toEqual([{ digest, timestampMs: 0 }])
  expect(heads).toBe(1)
  expect(calls).toBe(2)
  thumbnail.outputKey = `.9drive-private/thumb/other/${'d'.repeat(64)}/${digest}.webp`
  await expect(leasedArtifact(request)).rejects.toMatchObject({ status: 503, code: 'AI_PREVIEW_PENDING' })
  expect(binding.data.status).toBe('queued')
  expect(binding.data.attempt).toBe(0)
  thumbnail.outputKey = `.9drive-private/thumb/thumbnail/${'d'.repeat(64)}/${digest}.webp`
  calls = 0
  Reflect.set(prisma.aiJob, 'findFirst', async () => {
    calls++
    return calls === 1 ? job : { ...job, automaticRevoked: true }
  })
  expect(await leasedArtifact(request)).toBeNull()
  expect(heads).toBe(2)
  Reflect.set(prisma.aiJob, 'findFirst', async () => job)
  job.automaticRevoked = true
  expect(await leasedArtifact(request)).toBeNull()
  expect(heads).toBe(2)
  send.mockRestore()
})
