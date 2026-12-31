import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { maintainCompression } = require('../src/modules/compression/maintenance.js') as typeof import('../src/modules/compression/maintenance.js')

type Marker = { accountId: string; revision: string; nextCheck: Date }

function fixture(accounts: string[]) {
  // Prisma delegates are proxies; replace their methods through Reflect.
  const stub = (target: object, name: string, fn: (...args: any[]) => unknown) => {
    const original = Reflect.get(target, name)
    Reflect.set(target, name, fn)
    onTestFinished(() => { Reflect.set(target, name, original) })
  }
  const key = encryptText('fixture')
  const rows = accounts.map((accountId, i) => ({ id: `file-${i}`, jobId: `file-${i}`, accountId,
    objectId: `file-${i}`, userId: 'owner', state: 'promote', bytes: 1n, etag: '"version"', nextCheck: new Date(0) }))
  const files = rows.map(row => ({ id: row.id, providerFileId: row.objectId, sizeBytes: 1n,
    checksum: '"version"', name: row.id, connectedAccountId: row.accountId }))
  const markers = new Map<string, Marker>()
  const events: string[] = []
  const charges: Array<{ account: string; bytes: bigint }> = []
  let lockedStorage: string | undefined
  let duringList: (() => void | Promise<void>) | undefined
  const match = (where: Marker) => {
    const marker = markers.get(where.accountId)
    return marker?.revision === where.revision && +marker.nextCheck === +where.nextCheck ? marker : undefined
  }

  stub(prisma.connectedAccount, 'findFirst', async ({ where }) => ({ ...where, provider: 's3' }))
  stub(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }) => ({ bucket: where.connectedAccountId,
    region: 'us-east-1', accessKeyIdEncrypted: key, secretAccessKeyEncrypted: key, quotaBytes: null }))
  stub(prisma.file, 'findFirst', async ({ where }) => files.find(file =>
    file.providerFileId === where.providerFileId && file.connectedAccountId === where.connectedAccountId))
  let leaseChecks = 0
  stub(prisma.compressionJob, 'findMany', async ({ where }) => {
    if (where.status === 'leased') leaseChecks++
    return []
  })
  stub(prisma.compressionJob, 'findUnique', async ({ where }) => ({ fileId: where.id,
    file: files.find(file => file.id === where.id), status: 'completed' }))
  stub(prisma.compressionObject, 'findMany', async ({ where }) => rows.filter(row => row.nextCheck <= where.nextCheck.lte))
  stub(prisma.compressionObject, 'updateMany', async ({ where, data }) => {
    const row = rows.find(row => row.id === where.id && row.state === where.state && +row.nextCheck === +where.nextCheck)
    if (row) Object.assign(row, data)
    return { count: Number(!!row) }
  })
  stub(prisma.compressionObject, 'deleteMany', async ({ where }) => {
    const index = rows.findIndex(row => row.id === where.id && row.state === where.state)
    if (rows[index]?.state === 'promote') assert.equal(lockedStorage, rows[index]?.accountId)
    return { count: index < 0 ? 0 : rows.splice(index, 1).length }
  })
  const candidates = new Map<string, Date | null>()
  stub(prisma.storageAccount, 'findMany', async ({ where, take }) => {
    assert.equal(where.connectedAccount.status, 'connected')
    assert.equal(where.connectedAccount.user.sessions.some.revokedAt, null)
    assert.equal(where.connectedAccount.s3StorageConfig.quotaBytes.not, null)
    return [...candidates].filter(([id, sync]) => !markers.has(id) && (sync === null || sync <= where.OR[1].lastSyncedAt.lte))
      .slice(0, take).map(([connectedAccountId]) => ({ connectedAccountId }))
  })
  stub(prisma.compressionQuotaRefresh, 'createMany', async ({ data, skipDuplicates }) => {
    assert.equal(skipDuplicates, true)
    for (const marker of data) if (!markers.has(marker.accountId)) markers.set(marker.accountId, marker)
  })
  stub(prisma.compressionQuotaRefresh, 'upsert', async ({ where, create, update }) => {
    const marker = markers.get(where.accountId)
    markers.set(where.accountId, marker ? { ...marker, ...update } : create)
  })
  stub(prisma.compressionQuotaRefresh, 'findMany', async ({ where }) => [...markers.values()]
    .filter(row => row.nextCheck <= where.nextCheck.lte).map(row => ({ ...row })))
  stub(prisma.compressionQuotaRefresh, 'updateMany', async ({ where, data }) => {
    const marker = match(where)
    if (marker) Object.assign(marker, data)
    return { count: Number(!!marker) }
  })
  stub(prisma.compressionQuotaRefresh, 'deleteMany', async ({ where }) => {
    if (match(where)) markers.delete(where.accountId)
  })
  stub(prisma, '$transaction', async run => run(prisma))
  stub(prisma, '$queryRaw', async (sql: TemplateStringsArray, accountId: string) => {
    assert.match(sql.join(''), /FROM storage_accounts\s+WHERE .* FOR UPDATE/)
    lockedStorage = accountId
    return [{ id: accountId }]
  })
  stub(prisma.storageAccount, 'updateMany', async ({ where, data }) => {
    charges.push({ account: where.connectedAccountId, bytes: data.usedBytes.increment })
    lockedStorage = undefined
    return { count: 1 }
  })
  stub(prisma.storageAccount, 'findUnique', async () => null)
  stub(prisma.storageAccount, 'upsert', async ({ where, create }) => {
    assert.equal(create.usedBytes, 3n)
    events.push(`quota:${where.connectedAccountId}`)
  })
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | ListObjectsV2Command) => {
    if (command instanceof HeadObjectCommand) {
      events.push(`head:${command.input.Key}`)
      return { ContentLength: 1, ETag: '"version"' }
    }
    assert.ok(command instanceof ListObjectsV2Command)
    const { Bucket, ContinuationToken } = command.input
    events.push(`list:${Bucket}:${ContinuationToken ?? 'first'}`)
    if (ContinuationToken) await duringList?.()
    return ContinuationToken ? { Contents: [{ Size: 2 }] } : { Contents: [{ Size: 1 }], NextContinuationToken: 'second' }
  })
  return { rows, markers, events, charges, candidates, leaseChecks: () => leaseChecks, onList: (fn?: typeof duringList) => { duringList = fn } }
}

const scan = (account: string) => [`list:${account}:first`, `list:${account}:second`, `quota:${account}`]

test('compression checks each object but scans quota once per S3 account per pass', async () => {
  const { rows, markers, events, charges } = fixture(['a', 'a', 'b'])
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', 'head:file-1', 'head:file-2', ...scan('a'), ...scan('b')])
  assert.equal(rows.length, 0)
  assert.deepEqual(charges, [{ account: 'a', bytes: 1n }, { account: 'a', bytes: 1n }, { account: 'b', bytes: 1n }])
  assert.equal(markers.size, 0)
  await maintainCompression()
  assert.equal(events.length, 9)
})

test('failed S3 pagination is retried from the durable marker without replaying promotions', async () => {
  const { rows, markers, events, onList } = fixture(['a', 'a', 'b'])
  spyOn(console, 'warn').mockImplementation(() => {})
  let fail = true
  onList(() => { if (fail) { fail = false; throw new Error('fixture LIST failure') } })
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', 'head:file-1', 'head:file-2', ...scan('a').slice(0, 2), ...scan('b')])
  assert.equal(rows.length, 0)
  assert.deepEqual([...markers.keys()], ['a'])
  events.length = 0
  await maintainCompression()
  assert.deepEqual(events, [])
  markers.get('a')!.nextCheck = new Date(0)
  await maintainCompression()
  assert.deepEqual(events, scan('a'))
  assert.equal(markers.size, 0)
})

test('a quota scan cannot clear a newer reconciliation marker for the same account', async () => {
  const { rows, markers, events, onList } = fixture(['a', 'a'])
  const later = rows.pop()!
  onList(async () => {
    onList()
    const revision = markers.get('a')!.revision
    rows.push(later)
    await maintainCompression()
    assert.notEqual(markers.get('a')?.revision, revision)
  })
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', ...scan('a').slice(0, 2), 'head:file-1', 'quota:a'])
  assert.equal(rows.length, 0)
  assert.equal(markers.size, 1)
  markers.get('a')!.nextCheck = new Date(0)
  events.length = 0
  await maintainCompression()
  assert.deepEqual(events, scan('a'))
  assert.equal(markers.size, 0)
})

test('provider audits are bounded, skip recent audits and preserve an existing deferred marker', async () => {
  const { markers, events, candidates } = fixture([])
  const now = Date.now()
  const retry = { accountId: 'retry', revision: 'keep', nextCheck: new Date(now + 120000) }
  markers.set('retry', retry)
  candidates.set('recent', new Date(now - 300_000))
  for (const id of ['retry', 'a', 'b', 'c']) candidates.set(id, new Date(now - 3_700_000))
  await maintainCompression()
  assert.deepEqual(events, [...scan('a'), ...scan('b')])
  assert.deepEqual(markers.get('retry'), retry)
})

test('a newly connected bucket gets its first audit in maintenance', async () => {
  const { events, candidates } = fixture([])
  candidates.set('bucket', null)
  await maintainCompression()
  assert.deepEqual(events, scan('bucket'))
})

afterEach(() => { mock.restore() })


test('lease checks continue on every tick while a quota request is stalled', async () => {
  const { candidates, events, leaseChecks, onList } = fixture([])
  candidates.set('slow', new Date(0))
  const started = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  onList(() => {
    started.resolve()
    return unblock.promise
  })
  const first = maintainCompression()
  try {
    await started.promise
    await maintainCompression()
    await maintainCompression()
    assert.equal(leaseChecks(), 3)
    assert.deepEqual(events, scan('slow').slice(0, 2))
  } finally {
    unblock.resolve()
    await first
  }
  assert.deepEqual(events, scan('slow'))
})
