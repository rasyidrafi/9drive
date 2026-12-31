import { afterAll, beforeEach, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

type Row = Record<string, any>

const state = {
  files: [] as Row[],
  artifacts: [] as Row[],
  processingJobs: [] as Row[],
  mediaJobs: [] as Row[],
  compressionObjects: [] as Row[],
  canonicalPreviews: [] as Row[],
  frameCrops: [] as Row[],
  peopleThumbnails: [] as Row[],
  overrides: [] as Row[],
  savedFrames: [] as Row[],
  quotaRefreshes: [] as Row[],
  quotaRefreshCalls: 0,
  artifactScans: 0,
}

const clone = <T>(value: T): T => value === null || value === undefined ? value : { ...(value as Row) } as T

function matches(row: Row, where: Row = {}): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'OR') {
      if (!Array.isArray(expected) || !expected.some(value => matches(row, value as Row))) return false
      continue
    }
    if (key === 'AND') {
      const clauses = Array.isArray(expected) ? expected : [expected]
      if (!clauses.every(value => matches(row, value as Row))) return false
      continue
    }
    const actual = row[key]
    if (expected === null) {
      if (actual !== null && actual !== undefined) return false
      continue
    }
    if (expected instanceof Date) {
      if (!(actual instanceof Date) || actual.getTime() !== expected.getTime()) return false
      continue
    }
    if (typeof expected === 'object') {
      const filter = expected as Row
      if ('path' in filter && 'equals' in filter) {
        const field = String(filter.path).replace(/^\$\./, '')
        const value = actual !== null && typeof actual === 'object' ? (actual as Row)[field] : undefined
        if (value !== filter.equals) return false
        continue
      }
      if ('in' in filter) {
        if (!Array.isArray(filter.in) || !filter.in.includes(actual)) return false
        continue
      }
      if ('not' in filter) {
        if (filter.not === null ? actual === null : actual === filter.not) return false
        continue
      }
      if ('lte' in filter) {
        if (!(actual instanceof Date) || !(filter.lte instanceof Date) || actual.getTime() > filter.lte.getTime()) return false
        continue
      }
      if ('lt' in filter) {
        if (!(actual instanceof Date) || !(filter.lt instanceof Date) || actual.getTime() >= filter.lt.getTime()) return false
        continue
      }
      if ('gt' in filter) {
        if (!(actual instanceof Date) || !(filter.gt instanceof Date) || actual.getTime() <= filter.gt.getTime()) return false
        continue
      }
      if (!matches((actual ?? {}) as Row, filter)) return false
      continue
    }
    if (actual !== expected) return false
  }
  return true
}

function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) row[key] = value
}

function delegate(getRows: () => Row[], defaults: Row = {}) {
  return {
    findFirst: async ({ where }: Row) => {
      const row = getRows().find(value => matches(value, where))
      return row === undefined ? null : clone(row)
    },
    findUnique: async ({ where }: Row) => {
      const row = getRows().find(value => {
        if (where.accountId_objectKey !== undefined) {
          const { accountId, objectKey } = where.accountId_objectKey as Row
          return value.accountId === accountId && value.objectKey === objectKey
        }
        for (const [key, expected] of Object.entries(where)) {
          if (value[key] !== expected) return false
        }
        return true
      })
      return row === undefined ? null : clone(row)
    },
    findMany: async ({ where, take }: Row) => {
      const rows = getRows().filter(value => matches(value, where))
      return (take === undefined ? rows : rows.slice(0, take)).map(clone)
    },
    create: async ({ data }: Row) => {
      const row = { id: randomUUID(), ...defaults, ...data }
      getRows().push(row)
      return clone(row)
    },
    updateMany: async ({ where, data }: Row) => {
      let count = 0
      for (const row of getRows()) {
        if (!matches(row, where)) continue
        applyData(row, data)
        count++
      }
      return { count }
    },
    deleteMany: async ({ where }: Row) => {
      const rows = getRows()
      let count = 0
      for (let index = rows.length - 1; index >= 0; index--) {
        if (!matches(rows[index]!, where)) continue
        rows.splice(index, 1)
        count++
      }
      return { count }
    },
    upsert: async ({ where, create, update }: Row) => {
      const existing = getRows().find(value => Object.entries(where).every(([key, expected]) => value[key] === expected))
      if (existing !== undefined) {
        applyData(existing, update)
        return clone(existing)
      }
      const row = { ...create }
      getRows().push(row)
      return clone(row)
    },
  }
}

const artifactDefaults: Row = {
  storageFingerprint: null, verifiedEtag: null, verifiedVersion: null, verifiedModifiedAt: null, verifyAfter: null,
  deleteAfter: null, attemptKind: null, attemptId: null, writeExpiresAt: null, abandonedAt: null, absenceSeenAt: null,
  reclaimClaimedAt: null, reclaimAfter: null,
}

const prisma: Row = {
  file: delegate(() => state.files),
  privateArtifact: delegate(() => state.artifacts, artifactDefaults),
  processingJob: delegate(() => state.processingJobs),
  mediaJob: delegate(() => state.mediaJobs),
  compressionObject: delegate(() => state.compressionObjects),
  aiCanonicalPreview: delegate(() => state.canonicalPreviews),
  aiFrameCrop: delegate(() => state.frameCrops),
  aiPeopleThumbnail: delegate(() => state.peopleThumbnails),
  thumbnailOverride: delegate(() => state.overrides),
  savedFrame: delegate(() => state.savedFrames),
  compressionQuotaRefresh: delegate(() => state.quotaRefreshes),
  s3StorageConfig: { findFirst: async () => ({ quotaBytes: null }) },
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Array.isArray(strings) ? strings.join('?') : String(strings)
    if (sql.includes('storage_accounts')) return [{ id: 'storage-account' }]
    if (sql.includes('FROM files')) return [{ id: String(values[0]) }]
    return []
  },
  $transaction: async (run: (tx: Row) => Promise<unknown>) => await run(prisma),
}
const quotaRefresh = prisma.compressionQuotaRefresh as ReturnType<typeof delegate>
prisma.compressionQuotaRefresh = {
  ...quotaRefresh,
  upsert: async (args: Row) => { state.quotaRefreshCalls++; return await quotaRefresh.upsert(args) },
}
const privateArtifact = prisma.privateArtifact as ReturnType<typeof delegate>
prisma.privateArtifact = {
  ...privateArtifact,
  findMany: async (args: Row) => { state.artifactScans++; return await privateArtifact.findMany(args) },
}

mock.module('../src/config/prisma.js', () => ({ prisma }))

const testStorageConfig = {
  id: 'config', bucket: 'bucket', endpoint: 'https://s3.example.test', region: 'us-east-1',
  forcePathStyle: true, prefix: '9drive', updatedAt: new Date(1_000),
}
const testClient = new S3Client({ region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
let sendImpl: (command: unknown, options?: Row) => Promise<unknown> = async () => { throw new Error('Unexpected S3 command') }
testClient.send = ((command: unknown, options?: Row) => sendImpl(command, options)) as typeof testClient.send
let releases = 0
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async (accountId: string, userId: string) => {
    assert.equal(accountId, 'account')
    assert.equal(userId, 'user')
    return testStorageConfig
  },
  acquireS3Client: () => ({ client: testClient, release: () => { releases++ } }),
}))

const {
  abandonProcessingArtifacts, cleanPrivateArtifactAttempts, cleanPrivateArtifacts, confirmArtifactGeneration,
  artifactWriteGraceMs,
} = await import('../src/modules/s3/private-artifacts.js')
const { signArtifactPut } = await import('../src/modules/s3/direct-artifact.js')
const { artifactStorageFingerprint } = await import('../src/modules/s3/private-artifact-reclaim.js')

const testedHardPutDeadlineMs = 30_000
const testedClockSkewMs = 5_000
const reclaimEndpointEnv = JSON.stringify([{
  endpoint: testStorageConfig.endpoint, tested: true,
  testedHardPutDeadlineMs, clockSkewMs: testedClockSkewMs,
}])
const testStorageFingerprint = artifactStorageFingerprint(testStorageConfig)
assert.ok(testStorageFingerprint)

const digest = 'a'.repeat(64)
const leaseGeneration = 'b'.repeat(64)
const sourceFile = (): Row => ({
  id: 'source-file', userId: 'user', connectedAccountId: 'account', provider: 's3', providerFileId: 'original',
  name: 'source.webp', mimeType: 'image/webp', sizeBytes: 100n, checksum: '"source-etag"',
  contentSha256: 'c'.repeat(64), pendingSha256: null, status: 'active', deletedAt: null, compressedVersion: null,
  user: { status: 'active' }, connectedAccount: { id: 'account', userId: 'user', provider: 's3', status: 'connected' },
})
const processingKey = (jobId: string, name = 'frame.webp', value = digest) =>
  `.9drive-private/processing/${jobId}/${name}/${value}`
const mediaKey = (jobId: string, value = digest) =>
  `.9drive-private/thumb/${jobId}/${leaseGeneration}/${value}.webp`
const expiredWrite = () => new Date(Date.now() - Math.max(artifactWriteGraceMs, testedHardPutDeadlineMs + testedClockSkewMs) - 60_000)
const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } })
const headFor = (row: Row, overrides: Row = {}) => ({
  ETag: '"etag-1"', VersionId: undefined, ContentLength: Number(row.bytes), LastModified: new Date(10_000),
  ContentType: 'image/webp', ChecksumSHA256: Buffer.from(row.digest, 'hex').toString('base64'), ...overrides,
})

function seedArtifact(overrides: Row = {}): Row {
  const kind = overrides.attemptKind ?? 'processing'
  const attemptId = overrides.attemptId ?? randomUUID()
  const key = overrides.objectKey ?? (kind === 'processing' ? processingKey(attemptId) : mediaKey(attemptId))
  const row = {
    id: randomUUID(), accountId: 'account', userId: 'user', fileId: 'source-file', objectKey: key,
    digest: overrides.digest ?? digest, bytes: 42n, ...artifactDefaults, storageFingerprint: testStorageFingerprint,
    attemptKind: kind, attemptId, writeExpiresAt: expiredWrite(), ...overrides,
  }
  state.artifacts.push(row)
  return row
}

function seedProcessingJob(id: string, overrides: Row = {}): Row {
  const row = { id, userId: 'user', sourceFileId: 'source-file', status: 'cancelled', leaseExpiresAt: null,
    expiresAt: new Date(Date.now() + 60_000), ...overrides }
  state.processingJobs.push(row)
  return row
}

function seedMediaJob(id: string, overrides: Row = {}): Row {
  const row = { id, userId: 'user', fileId: 'source-file', status: 'completed', leaseExpiresAt: null, outputKey: null, ...overrides }
  state.mediaJobs.push(row)
  return row
}

let heads: string[] = []
let deletes: Row[] = []

beforeEach(() => {
  state.files = [sourceFile()]
  state.artifacts = []
  state.processingJobs = []
  state.mediaJobs = []
  state.compressionObjects = []
  state.canonicalPreviews = []
  state.frameCrops = []
  state.peopleThumbnails = []
  state.overrides = []
  state.savedFrames = []
  state.quotaRefreshes = []
  state.quotaRefreshCalls = 0
  state.artifactScans = 0
  heads = []
  deletes = []
  releases = 0
  process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS = reclaimEndpointEnv
  sendImpl = async () => { throw new Error('Unexpected S3 command') }
})

afterAll(() => { testClient.destroy() })

test('new attempt reclamation is disabled by default and ignores invalid endpoint opt-ins', async () => {
  const job = seedProcessingJob(randomUUID())
  const row = seedArtifact({ attemptId: job.id, writeExpiresAt: new Date(Date.now() - 600_000) })
  sendImpl = async () => { throw new Error('disabled reclamation must not contact storage') }
  const previous = process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS
  const invalidConfigs = [
    undefined,
    '',
    'not-json',
    JSON.stringify([{ endpoint: testStorageConfig.endpoint, tested: false, testedHardPutDeadlineMs: 1_000, clockSkewMs: 0 }]),
    JSON.stringify([{ endpoint: testStorageConfig.endpoint, tested: true, testedHardPutDeadlineMs: 300_001, clockSkewMs: 0 }]),
    JSON.stringify([{ endpoint: testStorageConfig.endpoint, tested: true, testedHardPutDeadlineMs: 1_000, clockSkewMs: 60_001 }]),
    JSON.stringify([{ endpoint: 'http://s3.example.test', tested: true, testedHardPutDeadlineMs: 1_000, clockSkewMs: 0 }]),
    JSON.stringify([
      { endpoint: testStorageConfig.endpoint, tested: true, testedHardPutDeadlineMs: 1_000, clockSkewMs: 0 },
      { endpoint: testStorageConfig.endpoint, tested: true, testedHardPutDeadlineMs: 2_000, clockSkewMs: 0 },
    ]),
  ]
  try {
    for (const config of invalidConfigs) {
      if (config === undefined) delete process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS
      else process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS = config
      state.artifactScans = 0
      await cleanPrivateArtifactAttempts()
      assert.equal(state.artifactScans, 0)
      assert.equal(state.artifacts.length, 1)
      assert.equal(heads.length, 0)
      assert.equal(deletes.length, 0)
      assert.equal(state.quotaRefreshCalls, 0)
      assert.equal(row.reclaimClaimedAt, null)
    }
  } finally {
    process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS = previous ?? reclaimEndpointEnv
  }
})

test('waits for the opted-in hard PUT deadline instead of a fixed post-expiry grace', async () => {
  process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS = JSON.stringify([{
    endpoint: testStorageConfig.endpoint, tested: true, testedHardPutDeadlineMs: 300_000, clockSkewMs: 10_000,
  }])
  const job = seedProcessingJob(randomUUID())
  const row = seedArtifact({ attemptId: job.id, writeExpiresAt: new Date(Date.now() - 180_000) })
  sendImpl = async () => { throw new Error('PUT could still be in flight before the hard deadline') }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(heads.length, 0)
  assert.equal(deletes.length, 0)
  assert.equal(row.reclaimClaimedAt, null)
  assert.ok(row.reclaimAfter instanceof Date)
  assert.ok(row.reclaimAfter.getTime() >= row.writeExpiresAt.getTime() + 310_000)

  row.writeExpiresAt = new Date(Date.now() - 320_000)
  row.reclaimAfter = null
  row.reclaimClaimedAt = null
  sendImpl = async (command, options) => {
    assert.ok(options?.abortSignal instanceof AbortSignal)
    if (command instanceof HeadObjectCommand) return headFor(row)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0]?.IfMatch, '"etag-1"')
  assert.equal(state.quotaRefreshCalls, 1)
})

test('fails closed when the endpoint is not opted in or the storage target fingerprint changed', async () => {
  const job = seedProcessingJob(randomUUID())
  const row = seedArtifact({ attemptId: job.id, storageFingerprint: 'f'.repeat(64) })
  sendImpl = async () => { throw new Error('mismatched storage target must not be contacted') }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(heads.length, 0)
  assert.equal(deletes.length, 0)
  assert.equal(row.reclaimClaimedAt, null)
  assert.ok(row.reclaimAfter instanceof Date)

  row.storageFingerprint = testStorageFingerprint
  row.reclaimAfter = null
  process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS = JSON.stringify([{
    endpoint: 'https://other.example.test', tested: true, testedHardPutDeadlineMs: 1_000, clockSkewMs: 0,
  }])
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(heads.length, 0)
  assert.equal(deletes.length, 0)
  assert.equal(row.reclaimClaimedAt, null)
})

test('reclaims an expired unconfirmed upload from an abandoned attempt only after two separated 404s', async () => {
  const job = seedProcessingJob(randomUUID())
  const row = seedArtifact({ attemptId: job.id })
  sendImpl = async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    heads.push(command.input.Key ?? '')
    throw notFound()
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.ok(row.absenceSeenAt instanceof Date)
  assert.ok(row.reclaimClaimedAt instanceof Date)
  assert.equal(deletes.length, 0)
  assert.equal(state.quotaRefreshes.length, 0)
  assert.equal(releases, 1)
  assert.equal(state.files.length, 1)
  assert.equal(state.files[0]?.providerFileId, 'original')

  // A later observation after the absence confirmation window removes only the stored reservation.
  row.absenceSeenAt = new Date(Date.now() - artifactWriteGraceMs - 1_000)
  row.reclaimAfter = new Date(0)
  heads = []
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(deletes.length, 0)
  assert.equal(heads.length, 1)
  assert.equal(heads[0], row.objectKey)
  assert.deepEqual(state.quotaRefreshes.map(value => value.accountId), ['account'])
})

test('does not trust a single 404 when the object appears next and uses the conditional delete guard', async () => {
  const job = seedProcessingJob(randomUUID(), { status: 'failed' })
  const row = seedArtifact({ attemptId: job.id })
  sendImpl = async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    throw notFound()
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(deletes.length, 0)

  row.absenceSeenAt = new Date(Date.now() - artifactWriteGraceMs - 1_000)
  row.reclaimAfter = new Date(0)
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(row, { VersionId: 'version-1' })
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0]?.Key, row.objectKey)
  assert.equal(deletes[0]?.IfMatch, '"etag-1"')
  assert.equal(deletes[0]?.VersionId, 'version-1')
  assert.equal(state.quotaRefreshes.length, 1)
})

test('conditionally deletes stored uploads and preserves rows on mismatch, dated generations and partial failure', async () => {
  const firstJob = seedProcessingJob(randomUUID())
  const first = seedArtifact({ attemptId: firstJob.id })
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(first, { VersionId: 'version-1' })
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(deletes.length, 1)
  assert.equal(deletes[0]?.IfMatch, '"etag-1"')
  assert.equal(deletes[0]?.VersionId, 'version-1')

  // A conflicting digest/length is fail-closed and never receives an unconditional delete.
  const mismatchJob = seedProcessingJob(randomUUID())
  const mismatch = seedArtifact({ attemptId: mismatchJob.id })
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(mismatch, { ChecksumSHA256: Buffer.from('d'.repeat(64), 'hex').toString('base64') })
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(deletes.length, 1)
  mismatch.reclaimAfter = new Date(0)
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(mismatch, { ContentLength: Number(mismatch.bytes) + 1 })
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(deletes.length, 1)
  assert.equal(state.quotaRefreshCalls, 1)
  assert.equal(mismatch.absenceSeenAt, null)
  state.artifacts = []

  // A failed remote delete keeps the claim fenced and retries without releasing quota early.
  const outageJob = seedProcessingJob(randomUUID())
  const outage = seedArtifact({ attemptId: outageJob.id })
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(outage)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    throw new Error('fixture outage')
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(state.quotaRefreshCalls, 1)
  assert.ok(outage.reclaimClaimedAt instanceof Date)
  outage.reclaimAfter = new Date(0)
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(outage)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(state.quotaRefreshCalls, 2)

  // A blank ETag only deletes through the dated generation plus exact size condition.
  const datedJob = seedProcessingJob(randomUUID())
  const dated = seedArtifact({ attemptId: datedJob.id })
  const modified = new Date(2_000_000)
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(dated, { ETag: '""', LastModified: modified })
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  const datedDelete = deletes.at(-1)
  assert.equal(datedDelete?.IfMatch, undefined)
  assert.equal((datedDelete?.IfMatchLastModifiedTime as Date).getTime(), modified.getTime())
  assert.equal(datedDelete?.IfMatchSize, Number(dated.bytes))
})

test('keeps the reclaim claim when the final database transaction fails after a conditional delete', async () => {
  const job = seedProcessingJob(randomUUID())
  const row = seedArtifact({ attemptId: job.id })
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(row)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  const originalTransaction = prisma.$transaction as (run: (tx: Row) => Promise<unknown>) => Promise<unknown>
  let failOnce = true
  prisma.$transaction = async (run: (tx: Row) => Promise<unknown>) => {
    if (failOnce) { failOnce = false; throw new Error('fixture database outage') }
    return await originalTransaction(run)
  }
  try { await cleanPrivateArtifactAttempts() } finally { prisma.$transaction = originalTransaction }
  assert.equal(state.artifacts.length, 1)
  assert.equal(deletes.length, 1)
  assert.equal(state.quotaRefreshCalls, 0)
  assert.ok(row.reclaimClaimedAt instanceof Date)
  assert.equal(row.absenceSeenAt, null)

  // The remote object was deleted, but the reclaimer still requires two fresh 404 observations.
  sendImpl = async () => { throw notFound() }
  row.reclaimAfter = new Date(0)
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.ok(row.absenceSeenAt)
  row.absenceSeenAt = new Date(Date.now() - artifactWriteGraceMs - 1_000)
  row.reclaimAfter = new Date(0)
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(state.quotaRefreshCalls, 1)
})

test('preserves live leases and late ACKs, then fences late sign and ACK after reclaim claims a row', async () => {
  const liveJob = seedProcessingJob(randomUUID(), { status: 'leased', leaseExpiresAt: new Date(Date.now() + 60_000) })
  const live = seedArtifact({ attemptId: liveJob.id })
  sendImpl = async () => { throw new Error('live artifact must not be inspected') }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(live.reclaimClaimedAt, null)
  assert.ok(live.reclaimAfter instanceof Date)
  assert.equal(heads.length, 0)

  // Backoff scheduling does not fence a legitimate late ACK while the attempt is alive.
  const source = sourceFile() as Parameters<typeof confirmArtifactGeneration>[0]
  await confirmArtifactGeneration(source, { key: live.objectKey, bytes: 42, digest, etag: '"etag-1"', version: null, modifiedAt: null })
  assert.equal(live.verifiedEtag, '"etag-1"')

  const fencedJob = seedProcessingJob(randomUUID(), { status: 'cancelled' })
  const fenced = seedArtifact({ attemptId: fencedJob.id })
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(fenced)
    assert.ok(command instanceof DeleteObjectCommand)
    throw new Error('fixture outage')
  }
  await cleanPrivateArtifactAttempts()
  assert.ok(fenced.reclaimClaimedAt instanceof Date)
  assert.equal(fenced.verifiedEtag, null)
  await assert.rejects(confirmArtifactGeneration(source, { key: fenced.objectKey, bytes: 42, digest, etag: '"etag-1"', version: null, modifiedAt: null }), { code: 'ARTIFACT_STALE' })
  assert.equal(fenced.verifiedEtag, null)
  await assert.rejects(signArtifactPut(source, { key: fenced.objectKey, bytes: 42, digest, mime: 'image/webp',
    expiresAt: new Date(Date.now() + 30_000), intent: { kind: 'processing', id: fencedJob.id } }), { code: 'ARTIFACT_STALE' })
})

test('reclaims confirmed abandoned processing output durably but leaves completed, referenced and legacy rows untouched', async () => {
  const abandonedJob = seedProcessingJob(randomUUID(), { status: 'failed' })
  const abandoned = seedArtifact({ attemptId: abandonedJob.id, verifiedEtag: '"etag-1"', verifiedVersion: null, verifiedModifiedAt: null })
  await abandonProcessingArtifacts([abandonedJob.id])
  assert.ok(abandoned.abandonedAt instanceof Date)
  let deleteFails = true
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(abandoned)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    if (deleteFails) throw new Error('fixture outage')
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 1)
  assert.equal(deletes.length, 1)
  // The durable abandonment marker survives removal of the processing job row.
  state.processingJobs = []
  abandoned.reclaimAfter = new Date(0)
  deleteFails = false
  sendImpl = async (command) => {
    if (command instanceof HeadObjectCommand) return headFor(abandoned)
    assert.ok(command instanceof DeleteObjectCommand)
    deletes.push(command.input as Row)
    return {}
  }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(state.quotaRefreshes.length, 1)

  // Completed outputs, even with an accidental marker, stay fail-closed and are never HEADed.
  const completedJob = seedProcessingJob(randomUUID(), { status: 'completed' })
  const completed = seedArtifact({ attemptId: completedJob.id, verifiedEtag: '"etag-1"', verifiedVersion: null, verifiedModifiedAt: null })
  state.overrides.push({ fileId: 'source-file', thumbnailReceipt: { key: completed.objectKey } })
  const completedMarked = seedArtifact({ attemptId: completedJob.id, objectKey: processingKey(completedJob.id, 'poster.webp'),
    verifiedEtag: '"etag-1"', verifiedVersion: null, verifiedModifiedAt: null, abandonedAt: new Date() })
  const referencedJob = seedProcessingJob(randomUUID(), { status: 'failed' })
  const referenced = seedArtifact({ attemptId: referencedJob.id, verifiedEtag: '"etag-1"', verifiedVersion: null,
    verifiedModifiedAt: null, abandonedAt: new Date() })
  state.savedFrames.push({ fileId: 'source-file', thumbnailReceipt: { key: referenced.objectKey } })
  const legacy = seedArtifact({ attemptKind: null, attemptId: null, writeExpiresAt: null })
  const jobless = seedArtifact({ attemptId: randomUUID(), verifiedEtag: '"etag-1"', verifiedVersion: null, verifiedModifiedAt: null })
  const mediaJob = seedMediaJob(randomUUID(), { status: 'completed' })
  const publishedMedia = seedArtifact({ attemptKind: 'media', attemptId: mediaJob.id, verifiedEtag: '"etag-1"',
    verifiedVersion: null, verifiedModifiedAt: null })
  mediaJob.outputKey = publishedMedia.objectKey
  const pastMediaJob = seedMediaJob(randomUUID(), { status: 'completed' })
  const pastMedia = seedArtifact({ attemptKind: 'media', attemptId: pastMediaJob.id, verifiedEtag: '"etag-1"',
    verifiedVersion: null, verifiedModifiedAt: null })
  pastMediaJob.outputKey = mediaKey(pastMediaJob.id, 'e'.repeat(64))
  const beforeHeads = heads.length
  sendImpl = async () => { throw new Error('published or legacy artifacts must not be inspected') }
  await cleanPrivateArtifactAttempts()
  assert.equal(heads.length, beforeHeads)
  assert.equal(state.artifacts.length, 7)
  assert.equal(deletes.length, 2)
  assert.ok(completedMarked.abandonedAt instanceof Date)
  assert.equal(publishedMedia.objectKey, mediaJob.outputKey)
  assert.equal(legacy.attemptKind, null)
  assert.equal(jobless.verifiedEtag, '"etag-1"')
  assert.equal(pastMedia.objectKey !== pastMediaJob.outputKey, true)
})

test('does not delete when another file still owns the object key or a receipt references it', async () => {
  const job = seedProcessingJob(randomUUID())
  const sourceKeyed = seedArtifact({ attemptId: job.id })
  state.files.push({ id: 'other-file', userId: 'user', connectedAccountId: 'account', providerFileId: sourceKeyed.objectKey,
    status: 'active', deletedAt: null })
  const referencedJob = seedProcessingJob(randomUUID())
  const referenced = seedArtifact({ attemptId: referencedJob.id })
  state.canonicalPreviews.push({ id: randomUUID(), userId: 'user', fileId: 'source-file', objectKey: referenced.objectKey })
  sendImpl = async () => { throw new Error('referenced artifacts must not be inspected') }
  await cleanPrivateArtifactAttempts()
  assert.equal(state.artifacts.length, 2)
  assert.equal(heads.length, 0)
  assert.equal(deletes.length, 0)
  assert.equal(sourceKeyed.verifiedEtag, null)
  assert.equal(referenced.verifiedEtag, null)
})

test('records attempt ownership and signed expiry at sign time for processing and media keys', async () => {
  const source = sourceFile() as Parameters<typeof signArtifactPut>[0]
  const job = seedProcessingJob(randomUUID())
  const key = processingKey(job.id)
  const firstEnd = new Date(Date.now() + 10_000)
  const signed = await signArtifactPut(source, { key, bytes: 42, digest, mime: 'image/webp', expiresAt: firstEnd,
    intent: { kind: 'processing', id: job.id } })
  assert.ok(new URL(signed.url).searchParams.get('X-Amz-Signature'))
  assert.equal(state.artifacts.length, 1)
  const row = state.artifacts[0]!
  assert.equal(row.attemptKind, 'processing')
  assert.equal(row.attemptId, job.id)
  assert.equal(row.storageFingerprint, testStorageFingerprint)
  assert.ok(row.writeExpiresAt instanceof Date)
  assert.ok(row.writeExpiresAt.getTime() > Date.now())
  assert.ok(row.writeExpiresAt.getTime() <= firstEnd.getTime())

  const laterEnd = new Date(Date.now() + 40_000)
  await signArtifactPut(source, { key, bytes: 42, digest, mime: 'image/webp', expiresAt: laterEnd,
    intent: { kind: 'processing', id: job.id } })
  assert.ok(row.writeExpiresAt.getTime() > firstEnd.getTime())

  const mediaJob = seedMediaJob(randomUUID())
  const mediaObject = mediaKey(mediaJob.id)
  await signArtifactPut(source, { key: mediaObject, bytes: 42, digest, mime: 'image/webp', expiresAt: new Date(Date.now() + 30_000) })
  const mediaRow = state.artifacts.find(value => value.objectKey === mediaObject)
  assert.ok(mediaRow)
  assert.equal(mediaRow.attemptKind, 'media')
  assert.equal(mediaRow.attemptId, mediaJob.id)

  await assert.rejects(signArtifactPut(source, { key, bytes: 42, digest, mime: 'image/webp', expiresAt: laterEnd,
    intent: { kind: 'processing', id: randomUUID() } }), /Invalid artifact intent/)
})

test('defers when the claimed row changes during HEAD instead of deleting against a stale snapshot', async () => {
  const row = seedArtifact()
  const requests: unknown[] = []
  sendImpl = async command => {
    requests.push(command)
    if (!(command instanceof HeadObjectCommand)) throw new Error('Unexpected S3 command')
    row.verifyAfter = new Date(Date.now() + 60_000)
    return headFor(row)
  }

  await cleanPrivateArtifactAttempts()

  assert.equal(requests.length, 1)
  assert.ok(requests[0] instanceof HeadObjectCommand)
  assert.ok(row.reclaimClaimedAt instanceof Date)
  assert.ok(state.artifacts.includes(row))
  assert.equal(state.quotaRefreshCalls, 0)
})

test('source deletion does not bypass the policy on an already claimed attempt', async () => {
  delete process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS
  const row = seedArtifact({ deleteAfter: new Date(0), reclaimClaimedAt: new Date() })
  let requests = 0
  sendImpl = async () => { requests++; throw notFound() }

  await cleanPrivateArtifacts()

  assert.equal(requests, 0)
  assert.ok(state.artifacts.includes(row))
})

test('scheduled source-deletion cleanup keeps two-absence behavior while attempt reaper is disabled', async () => {
  delete process.env.PRIVATE_ARTIFACT_RECLAIM_ENDPOINTS
  const row = seedArtifact({ attemptKind: null, attemptId: null, writeExpiresAt: null, fileId: 'deleted-file',
    verifiedEtag: '"etag-1"', verifiedVersion: null, verifiedModifiedAt: null, deleteAfter: new Date(0) })
  sendImpl = async (command) => {
    assert.ok(command instanceof HeadObjectCommand)
    heads.push(command.input.Key ?? '')
    throw notFound()
  }
  await cleanPrivateArtifacts()
  assert.equal(state.artifacts.length, 1)
  assert.ok(row.absenceSeenAt instanceof Date)
  assert.equal(state.quotaRefreshCalls, 0)
  assert.equal(deletes.length, 0)
  row.absenceSeenAt = new Date(Date.now() - artifactWriteGraceMs - 1_000)
  row.deleteAfter = new Date(0)
  await cleanPrivateArtifacts()
  assert.equal(state.artifacts.length, 0)
  assert.equal(state.quotaRefreshCalls, 1)
  assert.equal(deletes.length, 0)
  assert.equal(heads.length, 2)
})
