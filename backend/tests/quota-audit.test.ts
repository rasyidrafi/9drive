import { afterEach, mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const {
  QUOTA_DIRTY_RETRY_MS, QUOTA_FAILURE_BASE_MS, QUOTA_FAILURE_MAX_MS, quotaFailureDelayMs, quotaFailureNextCheck, quotaRescheduleCheck,
} = await import('../src/modules/s3/quota-audit.js')
const { prisma } = await import('../src/config/prisma.js')
const { queueQuotaAudit } = await import('../src/modules/s3/quota-holds.js')

function replace(target: object, name: string, fn: (...args: any[]) => unknown) {
  const original = Reflect.get(target, name)
  Reflect.set(target, name, fn)
  onTestFinished(() => { Reflect.set(target, name, original) })
}

test('quota failure backoff is bounded exponential with jitter and measured from settlement', () => {
  assert.equal(quotaFailureDelayMs(1, () => 0), 0.8 * QUOTA_FAILURE_BASE_MS)
  assert.equal(quotaFailureDelayMs(1, () => 1), 1.2 * QUOTA_FAILURE_BASE_MS)
  assert.equal(quotaFailureDelayMs(2, () => 0), 1.6 * QUOTA_FAILURE_BASE_MS)
  assert.equal(quotaFailureDelayMs(2, () => 1), 2.4 * QUOTA_FAILURE_BASE_MS)
  assert.equal(quotaFailureDelayMs(30, () => 1), QUOTA_FAILURE_MAX_MS)
  assert.ok(quotaFailureDelayMs(30, () => 0) >= 0.8 * QUOTA_FAILURE_MAX_MS)
  assert.ok(quotaFailureDelayMs(30, () => 0) <= QUOTA_FAILURE_MAX_MS)
  const settledAt = new Date(10_000_000)
  assert.equal(quotaFailureNextCheck(2, { settledAt, random: () => 0 }).getTime(), settledAt.getTime() + 1.6 * QUOTA_FAILURE_BASE_MS)
  assert.equal(quotaRescheduleCheck(settledAt).getTime(), settledAt.getTime() + QUOTA_DIRTY_RETRY_MS)
})

test('manual refresh queues once without modifying a pending lease or failure cooldown', async () => {
  const inserts: Array<{ data: Array<{ accountId: string; revision: string }>; skipDuplicates?: boolean }> = []
  replace(prisma.compressionQuotaRefresh, 'createMany', async (request: (typeof inserts)[number]) => {
    inserts.push(request)
    return { count: inserts.length === 1 ? 1 : 0 }
  })
  replace(prisma.compressionQuotaRefresh, 'updateMany', async () => assert.fail('pending audit must not be modified'))
  await queueQuotaAudit(prisma, 'account')
  await queueQuotaAudit(prisma, 'account')
  assert.deepEqual(inserts.map(({ data, skipDuplicates }) => [data[0]?.accountId, skipDuplicates]), [
    ['account', true], ['account', true],
  ])
  assert.ok(inserts.every(({ data }) => typeof data[0]?.revision === 'string'))
})

afterEach(() => { mock.restore() })
