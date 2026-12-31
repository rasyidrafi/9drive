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
const { syncS3Quota } = require('../src/modules/s3/s3.service.js') as typeof import('../src/modules/s3/s3.service.js')
const { QUOTA_DIRTY_RETRY_MS, QUOTA_FAILURE_BASE_MS, QUOTA_FAILURE_MAX_MS } = require('../src/modules/s3/quota-audit.js') as typeof import('../src/modules/s3/quota-audit.js')

type Marker = { accountId: string; revision: string; nextCheck: Date; failures?: number; leaseUntil?: Date | null }
type Page = { Contents?: { Key?: string; Size?: number }[]; NextContinuationToken?: string; IsTruncated?: boolean }
type ListHandler = (bucket: string | undefined, token: string | undefined) => Page | Promise<Page>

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
  const audits: Array<{ accountId: string; usedBytes: bigint }> = []
  const uploads = new Map<string, string[]>()
  let lockedStorage: string | undefined
  let duringList: (() => void | Promise<void>) | undefined
  let holdReads = 0
  let uploadQueries = 0
  const defaultList: ListHandler = (_bucket, token) => token
    ? { Contents: [{ Size: 2 }] }
    : { Contents: [{ Size: 1 }], NextContinuationToken: 'second' }
  let listHandler: ListHandler = defaultList
  const matchesMarker = (marker: Marker, where: any) => {
    if (where.accountId !== undefined && marker.accountId !== where.accountId) return false
    if (where.revision !== undefined && marker.revision !== where.revision) return false
    if (where.nextCheck !== undefined && +marker.nextCheck !== +where.nextCheck) return false
    if (where.leaseUntil instanceof Date && (marker.leaseUntil == null || +marker.leaseUntil !== +where.leaseUntil)) return false
    if (where.OR) {
      const leaseFreeAt = where.OR[1]?.leaseUntil?.lte
      if (!(marker.leaseUntil == null || (leaseFreeAt !== undefined && marker.leaseUntil <= leaseFreeAt))) return false
    }
    return true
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
  stub(prisma.compressionObject, 'findMany', async ({ where }) => {
    if (where.accountId !== undefined && where.nextCheck === undefined) {
      holdReads++
      const heldStates = ['uploading', 'staged', 'promote', 'clip']
      return rows.filter(row => row.accountId === where.accountId && heldStates.includes(row.state))
        .map(row => ({ id: row.id, objectId: row.objectId }))
    }
    return rows.filter(row => row.nextCheck <= where.nextCheck.lte)
  })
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
    let count = 0
    for (const marker of data) if (!markers.has(marker.accountId)) {
      markers.set(marker.accountId, { failures: 0, leaseUntil: null, ...marker })
      count++
    }
    return { count }
  })
  stub(prisma.compressionQuotaRefresh, 'upsert', async ({ where, create, update }) => {
    const marker = markers.get(where.accountId)
    markers.set(where.accountId, marker ? { ...marker, ...update } : { failures: 0, leaseUntil: null, ...create })
  })
  stub(prisma.compressionQuotaRefresh, 'findMany', async ({ where, take }) => {
    const dueAt = where.nextCheck.lte as Date
    const leaseFreeAt = (where.OR?.[1]?.leaseUntil?.lte as Date | undefined) ?? dueAt
    return [...markers.values()]
      .filter(row => row.nextCheck <= dueAt && (row.leaseUntil == null || row.leaseUntil <= leaseFreeAt))
      .sort((left, right) => +left.nextCheck - +right.nextCheck)
      .slice(0, take ?? 50)
      .map(row => ({ ...row }))
  })
  stub(prisma.compressionQuotaRefresh, 'updateMany', async ({ where, data }) => {
    let count = 0
    for (const marker of markers.values()) if (matchesMarker(marker, where)) {
      Object.assign(marker, data)
      count++
    }
    return { count }
  })
  stub(prisma.compressionQuotaRefresh, 'deleteMany', async ({ where }) => {
    for (const [accountId, marker] of markers) if (matchesMarker(marker, where)) {
      markers.delete(accountId)
      return { count: 1 }
    }
    return { count: 0 }
  })
  stub(prisma, '$transaction', async run => run(prisma))
  stub(prisma, '$queryRaw', async (sql: TemplateStringsArray, accountId: string) => {
    const text = sql.join('')
    if (/FROM upload_sessions/.test(text)) {
      uploadQueries++
      return (uploads.get(accountId) ?? []).map(key => ({ objectId: key }))
    }
    assert.match(text, /FROM storage_accounts\s+WHERE .* FOR UPDATE/)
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
    audits.push({ accountId: where.connectedAccountId, usedBytes: create.usedBytes })
    events.push(`quota:${where.connectedAccountId}`)
    return create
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
    return await listHandler(Bucket, ContinuationToken)
  })
  const seed = (accountId: string, revision = `seed-${accountId}`) => {
    markers.set(accountId, { accountId, revision, nextCheck: new Date(0), failures: 0, leaseUntil: null })
  }
  return { rows, markers, events, charges, candidates, audits, seed, leaseChecks: () => leaseChecks,
    holdReads: () => holdReads, uploadQueries: () => uploadQueries,
    onList: (fn?: typeof duringList) => { duringList = fn },
    setListHandler: (fn: ListHandler) => { listHandler = fn },
    setUploads: (accountId: string, keys: string[]) => { uploads.set(accountId, keys) } }
}

const scan = (account: string) => [`list:${account}:first`, `list:${account}:second`, `quota:${account}`]

test('compression checks each object but scans quota once per S3 account per due tick', async () => {
  const { rows, markers, events, charges } = fixture(['a', 'a', 'b'])
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', 'head:file-1', 'head:file-2', ...scan('a')])
  assert.equal(rows.length, 0)
  assert.deepEqual(charges, [{ account: 'a', bytes: 1n }, { account: 'a', bytes: 1n }, { account: 'b', bytes: 1n }])
  assert.deepEqual([...markers.keys()], ['b'])
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', 'head:file-1', 'head:file-2', ...scan('a'), ...scan('b')])
  assert.equal(markers.size, 0)
  const eventCount = events.length
  await maintainCompression()
  assert.equal(events.length, eventCount)
})

test('failed S3 pagination is retried from the durable marker without replaying promotions', async () => {
  const { rows, markers, events, onList } = fixture(['a', 'a', 'b'])
  spyOn(console, 'warn').mockImplementation(() => {})
  spyOn(console, 'warn').mockImplementation(() => {})
  let fail = true
  onList(() => { if (fail) { fail = false; throw new Error('fixture LIST failure') } })
  await maintainCompression()
  assert.deepEqual(events, ['head:file-0', 'head:file-1', 'head:file-2', ...scan('a').slice(0, 2)])
  assert.equal(rows.length, 0)
  assert.deepEqual([...markers.keys()].sort(), ['a', 'b'])
  assert.equal(markers.get('a')?.failures, 1)
  assert.equal(markers.get('a')?.leaseUntil, null)
  events.length = 0
  await maintainCompression()
  // WHY: a deferred failure must not starve the healthy account that was already due.
  assert.deepEqual(events, scan('b'))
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
  const started = Date.now()
  await maintainCompression()
  const finished = Date.now()
  assert.deepEqual(events, ['head:file-0', ...scan('a').slice(0, 2), 'head:file-1', 'quota:a'])
  assert.equal(rows.length, 0)
  assert.equal(markers.size, 1)
  const dirty = markers.get('a')!
  assert.equal(dirty.failures, 0)
  assert.equal(dirty.leaseUntil, null)
  assert.ok(dirty.nextCheck.getTime() >= started + QUOTA_DIRTY_RETRY_MS)
  assert.ok(dirty.nextCheck.getTime() <= finished + QUOTA_DIRTY_RETRY_MS)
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
  assert.deepEqual(events, scan('a'))
  assert.deepEqual(markers.get('retry'), retry)
  assert.deepEqual([...markers.keys()].sort(), ['b', 'retry'])
})

test('a newly connected bucket gets its first audit in maintenance', async () => {
  const { events, candidates } = fixture([])
  candidates.set('bucket', null)
  await maintainCompression()
  assert.deepEqual(events, scan('bucket'))
})

test('repeated quota scan timeouts back off after settlement and other accounts proceed', async () => {
  spyOn(console, 'warn').mockImplementation(() => {})
  const { markers, events, audits, seed, setListHandler } = fixture([])
  seed('a')
  seed('b')
  let failedAt = 0
  setListHandler(async (bucket, token) => {
    if (bucket === 'a') {
      await new Promise(resolve => setTimeout(resolve, 15))
      failedAt = Date.now()
      throw new Error('fixture timeout')
    }
    return token ? { Contents: [{ Size: 2 }] } : { Contents: [{ Size: 1 }], NextContinuationToken: 'second' }
  })
  await maintainCompression()
  const finishedFirst = Date.now()
  assert.deepEqual(events, ['list:a:first'])
  const first = markers.get('a')!
  assert.equal(first.failures, 1)
  assert.equal(first.leaseUntil, null)
  assert.ok(first.nextCheck.getTime() >= failedAt + 0.8 * QUOTA_FAILURE_BASE_MS)
  assert.ok(first.nextCheck.getTime() <= finishedFirst + 1.2 * QUOTA_FAILURE_BASE_MS)
  assert.equal(audits.length, 0)
  events.length = 0
  await maintainCompression()
  assert.deepEqual(events, scan('b'))
  assert.equal(markers.has('b'), false)
  assert.equal(markers.get('a')!.nextCheck.getTime(), first.nextCheck.getTime())
  events.length = 0
  await maintainCompression()
  assert.deepEqual(events, [])
  markers.get('a')!.nextCheck = new Date(0)
  await maintainCompression()
  const finishedSecond = Date.now()
  const second = markers.get('a')!
  assert.equal(second.failures, 2)
  assert.equal(second.leaseUntil, null)
  assert.ok(second.nextCheck.getTime() >= failedAt + 1.6 * QUOTA_FAILURE_BASE_MS)
  assert.ok(second.nextCheck.getTime() <= finishedSecond + 2.4 * QUOTA_FAILURE_BASE_MS)
  assert.ok(second.nextCheck.getTime() - failedAt <= QUOTA_FAILURE_MAX_MS + 60_000)
})

test('quota scans load hold keys once per scan and only trust an unchanged hold set', async () => {
  const { markers, events, audits, seed, setListHandler, setUploads, holdReads, uploadQueries } = fixture([])
  seed('a')
  setUploads('a', ['k1'])
  const pages: Page[] = [
    { Contents: [{ Key: 'k1', Size: 1 }, { Key: 'k2', Size: 2 }], NextContinuationToken: 'p2' },
    { Contents: [{ Key: 'k3', Size: 4 }], NextContinuationToken: 'p3' },
    { Contents: [{ Key: 'k4', Size: 8 }] },
  ]
  let pageIndex = 0
  setListHandler(() => pages[pageIndex++]!)
  await maintainCompression()
  assert.deepEqual(events, ['list:a:first', 'list:a:p2', 'list:a:p3', 'quota:a'])
  assert.equal(audits.at(-1)?.usedBytes, 14n)
  assert.equal(holdReads(), 2)
  assert.equal(uploadQueries(), 2)
  assert.equal(markers.size, 0)
})

test('a hold change during a quota scan reschedules without committing the snapshot', async () => {
  const { markers, events, audits, seed, setListHandler, setUploads } = fixture([])
  seed('a')
  setUploads('a', ['k1'])
  setListHandler((_bucket, token) => {
    if (!token) return { Contents: [{ Key: 'k1', Size: 1 }], NextContinuationToken: 'p2' }
    assert.equal(token, 'p2')
    setUploads('a', ['k1', 'k2'])
    return { Contents: [{ Key: 'k2', Size: 2 }] }
  })
  const started = Date.now()
  await maintainCompression()
  const finished = Date.now()
  assert.deepEqual(events, ['list:a:first', 'list:a:p2'])
  assert.equal(audits.length, 0)
  const dirty = markers.get('a')!
  assert.equal(dirty.revision, 'seed-a')
  assert.equal(dirty.failures, 0)
  assert.equal(dirty.leaseUntil, null)
  assert.ok(dirty.nextCheck.getTime() >= started + QUOTA_DIRTY_RETRY_MS)
  assert.ok(dirty.nextCheck.getTime() <= finished + QUOTA_DIRTY_RETRY_MS)
})

test('a scan cannot settle a lease that another worker reclaimed', async () => {
  const { markers, events, seed, onList } = fixture([])
  seed('a', 'old-revision')
  let stolenLease: Date | undefined
  onList(() => {
    const marker = markers.get('a')!
    stolenLease = new Date(Date.now() + 60_000)
    marker.leaseUntil = stolenLease
    marker.revision = 'new-revision'
  })
  await maintainCompression()
  assert.ok(events.includes('quota:a'))
  assert.equal(markers.size, 1)
  assert.equal(markers.get('a')!.revision, 'new-revision')
  assert.equal(markers.get('a')!.leaseUntil?.getTime(), stolenLease?.getTime())
})

test('an aborted quota scan stops paging without committing a snapshot', async () => {
  const { events, audits, setListHandler, setUploads, holdReads, uploadQueries } = fixture([])
  const controller = new AbortController()
  setUploads('a', ['k1'])
  setListHandler(() => {
    controller.abort(new Error('fixture abort'))
    return { Contents: [{ Key: 'k1', Size: 1 }], NextContinuationToken: 'p2' }
  })
  await assert.rejects(syncS3Quota('a', controller.signal), /fixture abort/)
  assert.deepEqual(events, ['list:a:first'])
  assert.equal(audits.length, 0)
  assert.equal(holdReads(), 0)
  assert.equal(uploadQueries(), 0)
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
