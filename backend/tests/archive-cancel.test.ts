import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import type { AuthRequest } from '../src/middleware/auth.middleware.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

function replace(object: object, key: string, value: unknown) {
  const original = Reflect.get(object, key)
  Reflect.set(object, key, value)
  onTestFinished(() => { Reflect.set(object, key, original) })
}

function response() {
  const state = { status: 200, body: undefined as unknown, ended: false }
  const res = {
    set() { return this },
    status(code: number) { state.status = code; return this },
    json(value: unknown) { state.body = value; return this },
    end() { state.ended = true; return this },
  } as unknown as Response
  return { res, state }
}

test('cancelling an owned archive fences queued or running jobs without truncating a write lease', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { downloadBatchFiles } = await import('../src/modules/files/file-route-batch-download.js')
  const id = crypto.randomUUID()
  const now = Date.now()
  let update: { where: Prisma.ArchiveJobWhereInput; data: Prisma.ArchiveJobUpdateManyMutationInput } | undefined
  replace(prisma.archiveJob, 'updateMany', async (args: typeof update) => {
    update = args
    return { count: 1 }
  })
  const { res, state } = response()
  await downloadBatchFiles({ body: { archiveId: id, cancel: true }, user: { id: 'owner' } } as AuthRequest, res)
  assert.equal(state.status, 204)
  assert.equal(state.ended, true)
  const where = update?.where
  const data = update?.data
  assert.ok(where && data)
  assert.equal(where.id, id)
  assert.equal(where.userId, 'owner')
  assert.deepEqual(where.status, { in: ['queued', 'running'] })
  assert.ok(where.expiresAt && typeof where.expiresAt === 'object' && 'gt' in where.expiresAt && where.expiresAt.gt instanceof Date)
  assert.ok(where.expiresAt.gt.getTime() >= now)
  assert.equal(data.status, 'failed')
  assert.equal(data.leaseHash, null)
  assert.equal('leaseUntil' in data, false)
  assert.ok(data.expiresAt instanceof Date)
  assert.ok(data.availableAt instanceof Date)
})

test('archive cancellation is idempotent for failed jobs and rejects ready, foreign or expired jobs', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { downloadBatchFiles } = await import('../src/modules/files/file-route-batch-download.js')
  let current: { status: string; expiresAt: Date } | null = null
  let updates = 0
  replace(prisma.archiveJob, 'updateMany', async () => ({ count: 0 }))
  replace(prisma.archiveJob, 'findFirst', async () => {
    updates++
    return current
  })
  const run = async (id: string) => {
    const { res, state } = response()
    const call = downloadBatchFiles({ body: { archiveId: id, cancel: true }, user: { id: 'owner' } } as AuthRequest, res)
    return { state, call }
  }
  current = { status: 'failed', expiresAt: new Date(0) }
  const failed = await run(crypto.randomUUID())
  await failed.call
  assert.equal(failed.state.status, 204)
  current = { status: 'ready', expiresAt: new Date(Date.now() + 60_000) }
  await assert.rejects((await run(crypto.randomUUID())).call, { code: 'ARCHIVE_UNAVAILABLE' })
  current = { status: 'queued', expiresAt: new Date(0) }
  await assert.rejects((await run(crypto.randomUUID())).call, { code: 'ARCHIVE_UNAVAILABLE' })
  current = null
  await assert.rejects((await run(crypto.randomUUID())).call, { code: 'ARCHIVE_UNAVAILABLE' })
  assert.equal(updates, 4)
})
