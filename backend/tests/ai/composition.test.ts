import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { catalogFixture } from './profile-management-catalog-fixture.js'

test('AI opt-in waits for the profile catalog and serves private routes without Redis', async () => {
  Object.assign(process.env, {
    DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused', FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
    AI_ENABLED: 'true', AI_REDIS_HOST: '',
  })
  const { prisma } = await import('../../src/config/prisma.js')
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const catalog = catalogFixture()
  let syncs = 0
  const tx: typeof catalog = {
    aiProfile: {
      ...catalog.aiProfile,
      createMany: async input => {
        syncs++
        entered.resolve()
        await gate.promise
        return catalog.aiProfile.createMany(input)
      },
    },
  }
  const savedTransaction = prisma.$transaction
  Reflect.set(prisma, '$transaction', async (run: (db: typeof tx) => Promise<unknown>) => run(tx))
  onTestFinished(() => { Reflect.set(prisma, '$transaction', savedTransaction) })
  const { app, startExtensions } = await import('../../src/app.js')
  let scans = 0
  Reflect.set(prisma.aiAutomationPolicy, 'findMany', async () => { scans++; return [] })
  Reflect.set(prisma.aiLabelTaxonomy, 'createMany', async () => ({ count: 1 }))
  const starting = startExtensions()
  await Promise.race([entered.promise, starting])
  assert.equal(syncs, 1)
  assert.equal(scans, 0, 'upload recovery must wait for catalog initialization')
  gate.resolve()
  await starting
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const admin = await fetch(`${base}/system/ai/workers`)
  assert.equal(admin.status, 401)
  assert.match(admin.headers.get('cache-control') ?? '', /no-store/)
  assert.equal((await fetch(`${base}/system/ai/policy`)).status, 401)
  const profiles = await fetch(`${base}/system/ai/profiles`)
  assert.equal(profiles.status, 401)
  assert.match(profiles.headers.get('cache-control') ?? '', /private.*no-store/)
  const worker = await fetch(`${base}/worker/v2/ai/register`, { method: 'POST' })
  assert.equal(worker.status, 400)
  assert.match(worker.headers.get('cache-control') ?? '', /no-store/)
  assert.ok(scans >= 1, 'upload recovery starts even without a Redis client')
  assert.equal(syncs, 1, 'route requests reuse the bootstrapped catalog')
  assert.deepEqual(Object.keys(require.cache).filter(path => /\/node_modules\/(bullmq|ioredis)\//.test(path)), [])
})
