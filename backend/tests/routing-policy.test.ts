import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { chooseAccount, eligibleAccounts } from '../src/modules/uploads/routing-policy.js'

const drive = (id: string, availableBytes: bigint | null) => ({
  id, provider: 'google_drive', createdAt: new Date(0),
  storageAccount: { totalBytes: 100n, availableBytes }, s3StorageConfig: null,
})
const bucket = (id: string, quotaBytes: bigint | null, status = 'active') => ({
  ...drive(id, 90n), provider: 's3', s3StorageConfig: { quotaBytes, status },
})
const pool = [drive('small', 30n), drive('large', 80n), bucket('capped', 100n),
  bucket('disabled', null, 'disabled'), bucket('changed-cap', 200n), drive('unknown', null)]
const policy = { mode: 'most_available', priorityAccountIds: ['small', 'capped', 'large'], roundRobinCursor: 0 }

test('S3 routing uses managed reservations and the current configured cap, not audit counters', () => {
  const s3ManagedBytes = new Map([['capped', 46n], ['changed-cap', 135n]])
  const candidates = eligibleAccounts(pool, { sizeBytes: 50n, reservedBytesByAccount: new Map([['large', 30n], ['capped', 5n]]), s3ManagedBytes })
  assert.deepEqual(candidates.map(({ account }) => account.id), ['large', 'changed-cap', 'unknown'])
  assert.equal(chooseAccount(candidates, policy)?.id, 'changed-cap')
  assert.equal(chooseAccount(eligibleAccounts(pool.slice(0, 3), { sizeBytes: 55n, reservedBytesByAccount: new Map(), s3ManagedBytes }), policy)?.id, 'large')
  assert.equal(chooseAccount(eligibleAccounts(pool.slice(0, 3), { sizeBytes: 91n, reservedBytesByAccount: new Map(), s3ManagedBytes }), policy), null)
})

test('uncapped S3 wins most-available; priority and round-robin use only eligible accounts', () => {
  const candidates = eligibleAccounts([...pool.slice(0, 3), bucket('uncapped', null), bucket('missing-counter', 100n)], {
    sizeBytes: 50n, reservedBytesByAccount: new Map(), s3ManagedBytes: new Map([['capped', 0n]]),
  })
  assert.ok(!candidates.some(({ account }) => account.id === 'missing-counter'))
  assert.equal(chooseAccount(candidates, policy)?.id, 'uncapped')
  assert.equal(chooseAccount(candidates, { ...policy, mode: 'priority' })?.id, 'capped')
  assert.deepEqual([0, 1, 2, 3].map(roundRobinCursor =>
    chooseAccount(candidates, { ...policy, mode: 'round_robin', roundRobinCursor })?.id),
  ['capped', 'large', 'uncapped', 'capped'])
})


test('ties use creation date then ID independently of database row order', () => {
  for (const pair of [
    [bucket('a', null), bucket('b', null)],
    [drive('a', null), drive('b', null)],
    [drive('a', 90n), bucket('b', 100n)],
  ]) {
    for (const accounts of [pair, [...pair].reverse()]) {
      const candidates = eligibleAccounts(accounts, { sizeBytes: 1n, reservedBytesByAccount: new Map(), s3ManagedBytes: new Map([['b', 10n]]) })
      for (const mode of ['most_available', 'priority', 'round_robin']) {
        assert.equal(chooseAccount(candidates, { ...policy, mode })?.id, 'a')
      }
    }
  }
  const accounts = [{ ...bucket('a', null), createdAt: new Date(100) }, bucket('z', null)]
  assert.equal(chooseAccount(eligibleAccounts(accounts, { sizeBytes: 1n, reservedBytesByAccount: new Map(), s3ManagedBytes: new Map() }), policy)?.id, 'z')
})
