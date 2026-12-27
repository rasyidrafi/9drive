import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

const url = process.env.COMPRESSION_TEST_DATABASE_URL

test('processing job timing follows lease, completion and retry transitions', {
  skip: !url && 'set COMPRESSION_TEST_DATABASE_URL to an isolated migrated compression_verify database',
}, async t => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  process.env.DATABASE_URL = db.href
  const { prisma } = await import('../src/config/prisma.js')
  const userId = randomUUID()
  t.after(async () => {
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
  })
  await prisma.user.create({ data: { id: userId, name: 'Timing test', role: 'admin',
    email: `${userId}@example.invalid`, passwordHash: 'unused' } })
  const job = await prisma.processingJob.create({ data: {
    userId, task: 'image.rendition', params: {}, inputBytes: 1n,
    expiresAt: new Date(Date.now() + 60_000),
  } })
  assert.equal(job.executionMode, 'external-only')
  assert.ok(job.fallbackAt instanceof Date)
  assert.ok(job.queuedAt instanceof Date)
  await prisma.processingJob.update({ where: { id: job.id }, data: { status: 'leased' } })
  let row = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.ok(row.startedAt instanceof Date)
  assert.equal(row.processingFinishedAt, null)
  await prisma.processingJob.update({ where: { id: job.id }, data: { status: 'completed' } })
  row = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.ok(row.processingFinishedAt instanceof Date)
  assert.ok(row.completedAt instanceof Date)
  await prisma.processingJob.update({ where: { id: job.id }, data: { status: 'queued' } })
  row = await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.equal(row.startedAt, null)
  assert.equal(row.processingFinishedAt, null)
  assert.equal(row.completedAt, null)
  assert.ok(row.queuedAt.getTime() >= job.queuedAt.getTime())
})
