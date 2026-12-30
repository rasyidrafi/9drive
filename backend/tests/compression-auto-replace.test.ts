import { mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@127.0.0.1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const decisions: { id: string; action: string }[] = []
let shouldFail = false
mock.module('../src/modules/compression/publication.js', () => ({
  decide: async ({ id, action }: { id: string; action: string }) => {
    decisions.push({ id, action })
    if (shouldFail) throw new Error('fixture')
  },
  endAttempt: async () => {},
}))
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { maintainCompression } = require('../src/modules/compression/maintenance.js') as typeof import('../src/modules/compression/maintenance.js')

function setup() {
  const updates: { where: unknown; data: { errorCode: string } }[] = []
  const seen: { status?: string; mode?: string | { in: string[] } }[] = []
  const stub = (target: object, name: string, fn: (...args: any[]) => unknown) => {
    const original = Reflect.get(target, name)
    Reflect.set(target, name, fn)
    onTestFinished(() => { Reflect.set(target, name, original) })
  }
  decisions.length = 0
  shouldFail = false
  stub(prisma.compressionJob, 'findMany', async ({ where }) => {
    seen.push(where)
    if (where.mode === 'replace-v2') return [{ id: 'auto', userId: 'owner' }]
    if (where.mode?.in?.includes('review')) return [{ id: 'expired', userId: 'owner' }]
    return []
  })
  stub(prisma.compressionJob, 'updateMany', async input => { updates.push(input); return { count: 1 } })
  stub(prisma.compressionObject, 'findMany', async () => [])
  stub(prisma.storageAccount, 'findMany', async () => [])
  stub(prisma.compressionQuotaRefresh, 'findMany', async () => [])
  return { updates, seen }
}

test('automatic jobs publish while expired review jobs are discarded separately', async () => {
  const { seen } = setup()
  await maintainCompression()
  assert.deepEqual(decisions, [{ id: 'auto', action: 'replace' }, { id: 'expired', action: 'discard' }])
  assert.ok(seen.some(where => where.mode === 'replace-v2'))
  assert.ok(seen.some(where => typeof where.mode === 'object' && where.mode.in.includes('review')))
})

test('failed automatic publication is deferred and not discarded', async () => {
  const { updates } = setup()
  shouldFail = true
  await maintainCompression()
  assert.equal(updates.length, 2)
  assert.equal(updates[0]?.data.errorCode, 'PUBLICATION_BLOCKED')
  assert.equal(decisions.filter(value => value.id === 'auto' && value.action === 'discard').length, 0)
})
