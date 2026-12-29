import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { Prisma, type AiPeopleScope } from '@prisma/client'
import { lockWorkScope } from '../../src/modules/ai/people/scope-work.js'
import { faceData, faceDecision } from '../../src/modules/ai/people/storage-rows.js'
import { claim, defer, enqueue, followUpRevision, reconcile, removePending, scheduleDisposition, scheduleEdit, targets } from '../../src/modules/ai/people/work.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import type { Face } from '../../src/modules/ai/people/types.js'
import { faceProfileId } from './face-fixture.js'

type RawCall = { sql: string; values: unknown[] }

function rawTx(reply: unknown = 0) {
  const calls: RawCall[] = []
  const tx = {
    async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const query = Prisma.sql(strings, ...values)
      calls.push({ sql: query.sql, values: query.values })
      return reply
    },
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const query = Prisma.sql(strings, ...values)
      calls.push({ sql: query.sql, values: query.values })
      return []
    },
  }
  return { tx: tx as unknown as Tx, calls }
}

test('enqueue and disposition requeue select only current, canonical, non-ignored observations', async () => {
  const { tx, calls } = rawTx()
  await enqueue(tx, { userId: 'owner', profileId: faceProfileId, revision: 12,
    ids: ['ignored-face', 'canonical-face', 'canonical-face'] })
  assert.equal(calls.length, 1)
  assert.match(calls[0].sql, /INSERT INTO ai_people_work/)
  assert.match(calls[0].sql, /a\.sample_index=-1 AND a\.ignored=FALSE/)
  assert.match(calls[0].sql, /s\.available=TRUE/)
  assert.match(calls[0].sql, /r\.completed_at=s\.version/)
  assert.match(calls[0].sql, /scope\.enabled=TRUE/)
  assert.ok(calls[0].values.includes('ignored-face'))
  assert.ok(calls[0].values.includes('canonical-face'))
  assert.ok(calls[0].values.includes(12))

  await scheduleDisposition(tx, { userId: 'owner', profileId: faceProfileId, revision: 13, ids: ['restored-face'] })
  assert.equal(calls.length, 2)
  assert.ok(calls[1].values.includes('restored-face'))
  assert.ok(calls[1].values.includes(13))
})

test('no-op follow-ups stay at the current owner revision', () => {
  assert.equal(followUpRevision({ currentRevision: 21, nextRevision: 22, changed: false }), 21)
  assert.equal(followUpRevision({ currentRevision: 21, nextRevision: 22, changed: true }), 22)
})

test('manual removal cancels only requested pending rows inside the owner/profile scope', async () => {
  let where: unknown
  const tx = { aiPeopleWork: { deleteMany: async (args: { where: unknown }) => { where = args.where } } } as unknown as Tx
  await removePending(tx, { userId: 'owner', profileId: faceProfileId, ids: ['one', 'one', 'two'] })
  assert.deepEqual(where, { userId: 'owner', profileId: faceProfileId, faceId: { in: ['one', 'two'] } })
})

test('manual regroup schedules only active indexed faces', async () => {
  const { tx, calls } = rawTx()
  await scheduleEdit(tx, { userId: 'owner', profileId: faceProfileId, revision: 14,
    active: new Set(['active-face']), ids: ['active-face', 'ignored-face', 'unindexed-face'] })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].values.includes('active-face'))
  assert.ok(!calls[0].values.includes('ignored-face'))
  assert.ok(!calls[0].values.includes('unindexed-face'))
})

test('reconcile filters ignored and sampled rows again before inserting work', async () => {
  const calls: RawCall[] = []
  let updated: unknown
  let rawCount = 0
  const tx = {
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const query = Prisma.sql(strings, ...values)
      calls.push({ sql: query.sql, values: query.values })
      rawCount++
      return rawCount === 1 ? [{ id: 'eligible-face' }] : []
    },
    async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      const query = Prisma.sql(strings, ...values)
      calls.push({ sql: query.sql, values: query.values })
      return 1
    },
    aiPeopleScope: { update: async (args: { data: unknown }) => { updated = args.data } },
  } as unknown as Tx
  const state = { userId: 'owner', profileId: faceProfileId, workKey: null, cursor: null } as AiPeopleScope
  await reconcile(tx, { state, key: 'policy-key', revision: 20 })
  assert.equal(calls.length, 2)
  assert.match(calls[0].sql, /a\.sample_index=-1 AND a\.ignored=FALSE/)
  assert.match(calls[1].sql, /a\.sample_index=-1 AND a\.ignored=FALSE/)
  assert.ok(calls[1].values.includes('eligible-face'))
  assert.deepEqual(updated, { workKey: 'policy-key', cursor: null })
})

test('claim repeats eligibility and revision guards at removal time', async () => {
  const { tx, calls } = rawTx(0)
  const claimed = await claim(tx, { userId: 'owner', profileId: faceProfileId,
    target: { id: 'face', resultId: 'result', pass: 1, revision: 42 } })
  assert.equal(claimed, false)
  assert.match(calls[0].sql, /DELETE w FROM ai_people_work/)
  assert.match(calls[0].sql, /a\.sample_index=-1 AND a\.ignored=FALSE/)
  assert.ok(calls[0].values.includes(42))
  assert.ok(calls[0].values.includes(1))
})

test('retry deferral refuses work already removed by a disposition change', async () => {
  const { tx, calls } = rawTx(0)
  await assert.rejects(defer(tx, { userId: 'owner', profileId: faceProfileId,
    batch: [{ id: 'ignored-face', resultId: 'result', pass: 1, revision: 42 }] }), /People work was rescheduled/)
  assert.match(calls[0].sql, /UPDATE ai_people_work SET ready_at=/)
  assert.ok(calls[0].values.includes('ignored-face'))
  assert.ok(calls[0].values.includes(42))
})

test('target scans keep the same active observation and indexed-source guards', async () => {
  const { tx, calls } = rawTx()
  await targets(tx, { userId: 'owner', profileId: faceProfileId, space: {
    profileId: faceProfileId, task: 'face.analysis', modelId: 'face-model', modelRevision: 'v1', dimension: 2,
    collection: 'face-collection',
  } })
  assert.match(calls[0].sql, /a\.sample_index=-1 AND a\.ignored=FALSE/)
  assert.match(calls[0].sql, /e\.state='indexed'/)
  assert.match(calls[0].sql, /e\.source_updated_at=r\.completed_at/)
  assert.match(calls[0].sql, /scope\.enabled=TRUE/)
})

test('scope lock rejects work computed from an older owner revision', async () => {
  let queries = 0
  const tx = {
    async $executeRaw() { return 1 },
    async $queryRaw() { queries++; return [{ id: 'owner' }] },
    user: { findFirst: async () => ({ aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision: 8 } }) },
  } as unknown as Tx
  await assert.rejects(lockWorkScope(tx, { userId: 'owner', profileId: faceProfileId, revision: 7, scopeEpoch: 2 }),
    (error: unknown) => error instanceof Error && 'code' in error && error.code === 'PEOPLE_CONFLICT')
  assert.equal(queries, 3)
})

test('normal storage writes preserve ignored disposition explicitly', () => {
  const face: Face = { id: 'face', fileId: 'file', resultId: 'result', slot: 0, space: faceProfileId,
    personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false, ignored: true }
  assert.equal(faceDecision(face).ignored, true)
  assert.equal(faceData('owner', face).ignored, true)
})
