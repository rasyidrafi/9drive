import { describe, expect, mock, test } from 'bun:test'

let headResult: { ETag?: string; ContentLength?: number; LastModified?: Date } = {}
let headError: Error | undefined
let headCalls = 0
let lastResponseContentType: string | undefined

mock.module('../src/modules/s3/s3-pool.js', () => ({
  acquireS3Client: () => ({
    client: {
      send: async () => {
        headCalls++
        if (headError !== undefined) throw headError
        return headResult
      },
    },
    release: () => {},
  }),
}))

mock.module('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: async (_client: unknown, command: { input: { IfMatch?: string; VersionId?: string; ResponseContentType?: string } }) => {
    lastResponseContentType = command.input.ResponseContentType
    const signed = command.input.IfMatch !== undefined ? 'host;if-match' : 'host'
    const version = command.input.VersionId !== undefined ? `&versionId=${command.input.VersionId}` : ''
    return `https://storage.test/bucket/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=x&X-Amz-Date=20260101T000000Z` +
      `&X-Amz-Expires=600&X-Amz-Signature=sig&X-Amz-SignedHeaders=${encodeURIComponent(signed)}${version}`
  },
}))

const { browserGrants, workerGrants } = await import('../src/modules/s3/browser-artifacts.js')

const digest = 'a'.repeat(64)
const key = `.9drive-private/thumb/${'b'.repeat(64)}/${digest}.webp`
const proofModified = new Date(Date.UTC(2026, 0, 1))
const headModified = new Date(Date.UTC(2026, 0, 2, 3, 4, 5))
const fakeDb = {
  privateArtifact: {
    findMany: async () => [{
      userId: 'user', accountId: 'acc', fileId: 'file-1', objectKey: key, bytes: BigInt(4), digest,
      verifiedVersion: null, verifiedEtag: '"stale-etag"', verifiedModifiedAt: proofModified,
      verifyAfter: null, deleteAfter: null,
    }],
  },
  s3StorageConfig: {
    findMany: async () => [{
      id: 'cfg', connectedAccountId: 'acc', userId: 'user', bucket: 'bucket', endpoint: null, region: 'filen',
      accessKeyIdEncrypted: 'x', secretAccessKeyEncrypted: 'y', forcePathStyle: true, prefix: '9drive', updatedAt: new Date(),
    }],
  },
}
const item = {
  file: { id: 'file-1', userId: 'user', connectedAccountId: 'acc', provider: 's3', providerFileId: 'provider/original' },
  receipt: { key, bytes: 4, digest, mime: 'image/webp' },
  cached: false,
}
const db = fakeDb as unknown as Parameters<typeof workerGrants>[0]

function reset() {
  headResult = {}
  headError = undefined
  headCalls = 0
  lastResponseContentType = undefined
}

describe('storage pin rebinding', () => {
  test('worker grant rebinds to modification time when HEAD returns no etag', async () => {
    reset()
    headResult = { ContentLength: 4, LastModified: headModified }
    const grants = await workerGrants(db, [item])
    const result = grants.get(item) as { url: string; ifMatch?: string; verifiedModifiedMs?: number }
    expect(result.ifMatch).toBeUndefined()
    expect(result.verifiedModifiedMs).toBe(headModified.getTime())
    expect(lastResponseContentType).toBe('image/webp')
    expect(headCalls).toBe(1)
  })

  test('worker grant keeps the proof pin when HEAD still returns it', async () => {
    reset()
    headResult = { ETag: '"stale-etag"', ContentLength: 4, LastModified: proofModified }
    const result = (await workerGrants(db, [item])).get(item) as { ifMatch?: string; verifiedModifiedMs?: number }
    expect(result.ifMatch).toBe('"stale-etag"')
    expect(result.verifiedModifiedMs).toBe(proofModified.getTime())
    expect(headCalls).toBe(1)
  })

  test('worker grant falls back to the proof pin when HEAD fails', async () => {
    reset()
    headError = new Error('storage unavailable')
    const result = (await workerGrants(db, [item])).get(item) as { ifMatch?: string }
    expect(result.ifMatch).toBe('"stale-etag"')
    expect(headCalls).toBe(1)
  })

  test('worker grant is skipped when HEAD length contradicts the receipt', async () => {
    reset()
    headResult = { ContentLength: 999, LastModified: headModified }
    const grants = await workerGrants(db, [item])
    expect(grants.get(item)).toBeUndefined()
  })

  test('browser grants never rebind or probe storage', async () => {
    reset()
    headResult = { ContentLength: 4, LastModified: headModified }
    const result = (await browserGrants(db, [item])).get(item) as { ifMatch?: string; verifiedModifiedMs?: number }
    expect(result.ifMatch).toBe('"stale-etag"')
    expect(result.verifiedModifiedMs).toBeUndefined()
    expect(headCalls).toBe(0)
  })
})
