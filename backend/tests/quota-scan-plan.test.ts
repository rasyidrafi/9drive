import { test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  accountNeedsQuotaScan,
  accountsNeedingQuotaScan,
  coalesceQuotaScan,
  refreshStaleQuotas,
  type QuotaScanAccount,
} from '../src/modules/uploads/quota-scan-plan.js'

const NOW = Date.now()
const freshAt = new Date(NOW - 60_000)
const staleAt = new Date(NOW - 10 * 60_000)

const cappedS3 = (id: string, over: Partial<QuotaScanAccount> = {}): QuotaScanAccount => ({
  id, provider: 's3', s3StorageConfig: { quotaBytes: 100n, status: 'active' },
  storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt: freshAt }, ...over,
})
const uncappedS3 = (id: string, over: Partial<QuotaScanAccount> = {}): QuotaScanAccount => ({
  ...cappedS3(id, over), s3StorageConfig: { quotaBytes: null, status: 'active' },
})
const drive = (id: string, over: Partial<QuotaScanAccount> = {}): QuotaScanAccount => ({
  id, provider: 'google_drive', s3StorageConfig: null,
  storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt: freshAt }, ...over,
})
const plan = (accounts: QuotaScanAccount[]) => accountsNeedingQuotaScan(accounts, NOW).map(a => a.id)

test('uncapped and inactive S3 buckets never need a scan', () => {
  assert.equal(accountNeedsQuotaScan(uncappedS3('u', { storageAccount: null }), NOW), false)
  assert.equal(accountNeedsQuotaScan(cappedS3('d', { s3StorageConfig: { quotaBytes: 100n, status: 'disabled' } }), NOW), false)
  assert.equal(accountNeedsQuotaScan(cappedS3('n', { s3StorageConfig: null }), NOW), false)
})

test('capped buckets keep the original freshness bound: stale scans even when the snapshot claims ample space', () => {
  // External writers bypass UploadSession reservations, so a stale snapshot
  // that looks roomy proves nothing — it must be rescanned before admission.
  assert.deepEqual(plan([cappedS3('c', { storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt: staleAt } })]), ['c'])
  assert.deepEqual(plan([cappedS3('c')]), [])
})

test('capped snapshots reject invalid, future and expired timestamps at the freshness boundary', () => {
  for (const lastSyncedAt of [null, new Date(NaN), new Date(NOW + 1), new Date(NOW - 300_001)]) {
    assert.deepEqual(plan([cappedS3('c', { storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt } })]), ['c'])
  }
  const lastSyncedAt = new Date(NOW - 300_000)
  assert.deepEqual(plan([cappedS3('c', { storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt } })]), [])
})

test('newly capped or mismatched snapshots scan even when fresh', () => {
  for (const storageAccount of [
    { totalBytes: 200n, availableBytes: 90n, lastSyncedAt: freshAt }, // cap changed under the counters
    { totalBytes: null, availableBytes: null, lastSyncedAt: freshAt }, // synced while uncapped
    { totalBytes: 100n, availableBytes: 101n, lastSyncedAt: freshAt },
    { totalBytes: 100n, availableBytes: null, lastSyncedAt: freshAt }, // unknown availability
    null, // never synced
  ]) {
    assert.equal(accountNeedsQuotaScan(cappedS3('c', { storageAccount }), NOW), true)
  }
})

test('google drive rescans stale or never-synced snapshots and trusts fresh ones', () => {
  assert.deepEqual(plan([drive('g', { storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt: staleAt } })]), ['g'])
  assert.deepEqual(plan([drive('g')]), [])
  assert.deepEqual(plan([drive('g', { storageAccount: null })]), ['g'])
})

test('concurrent uploads coalesce into one scan per account; other accounts scan independently', async () => {
  let scans = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const scan = async () => { scans += 1; await gate }
  const waiters = [coalesceQuotaScan('a', scan), coalesceQuotaScan('a', scan), coalesceQuotaScan('a', scan), coalesceQuotaScan('b', scan)]
  assert.equal(new Set(waiters.slice(0, 3)).size, 1) // same promise object shared
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(scans, 2)
  release()
  await Promise.all(waiters)
  // Settled scans are forgotten: the next caller runs a fresh scan.
  await coalesceQuotaScan('a', scan)
  assert.equal(scans, 3)
})

test('a failed scan propagates to every waiter and clears the flight', async () => {
  let attempts = 0
  const failing = async () => { attempts += 1; throw new Error('LIST failed') }
  const results = await Promise.allSettled([coalesceQuotaScan('a', failing), coalesceQuotaScan('a', failing)])
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected'])
  assert.equal(attempts, 1)
  await coalesceQuotaScan('a', async () => { attempts += 1 })
  assert.equal(attempts, 2)
})

test('refreshStaleQuotas scans only stale accounts, coalesces duplicates, and reloads once', async () => {
  const scanned: string[] = []
  let reloads = 0
  const reloaded = [drive('g')]
  const accounts = [
    cappedS3('fresh'),
    cappedS3('stale', { storageAccount: { totalBytes: 100n, availableBytes: 90n, lastSyncedAt: staleAt } }),
    uncappedS3('uncapped', { storageAccount: null }),
  ]
  const { accounts: fresh, scannedAccountIds } = await refreshStaleQuotas(accounts, {
    now: NOW,
    scan: async (account) => { scanned.push(account.id) },
    reload: async () => { reloads += 1; return reloaded },
  })
  assert.deepEqual(scanned, ['stale'])
  assert.deepEqual(scannedAccountIds, ['stale'])
  assert.equal(reloads, 1)
  assert.deepEqual(fresh, reloaded)

  const none = await refreshStaleQuotas([cappedS3('fresh')], {
    now: NOW,
    scan: async () => { throw new Error('must not scan') },
    reload: async () => { throw new Error('must not reload') },
  })
  assert.deepEqual(none.scannedAccountIds, [])
})
