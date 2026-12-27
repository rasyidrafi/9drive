import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { usageShares, getWorkspaceMetrics } from '../src/modules/storage/metrics.ts'

function account(usedBytes, totalBytes = null) {
  return { provider: 's3', storageAccount: { usedBytes, totalBytes } }
}

test('quota arcs represent used bytes regardless of capped or uncapped capacity', () => {
  const accounts = [account('1'), account('2', '500'), account('1', '1')]
  assert.deepEqual(usageShares(accounts), [{ start: 0, end: 25 }, { start: 25, end: 75 }, { start: 75, end: 100 }])
  assert.deepEqual(getWorkspaceMetrics(accounts), { total: null, available: null, used: 4n, uncapped: true })
})

test('single accounts, empty usage and incomplete measurements do not imply a full ring', () => {
  for (const accounts of [[], [account('100')], [account('0'), account('0')], [account('1'), {}], [account('-1'), account('8')]]) {
    assert.deepEqual(usageShares(accounts), [])
  }
})

test('large measurements and zero-byte accounts keep contiguous arcs', () => {
  const shares = usageShares(['9223372036854775807', '0', '9223372036854775807', '9223372036854775807'].map(n => account(n)))
  assert.equal(shares[0].start, 0)
  assert.equal(shares[1].start, shares[1].end)
  for (let i = 1; i < shares.length; i++) assert.equal(shares[i].start, shares[i - 1].end)
  assert.equal(shares.at(-1).end, 100)
})
