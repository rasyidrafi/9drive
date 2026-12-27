import { afterEach, beforeAll, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { prisma } from '../../src/config/prisma.js'
import { vectorConfig } from '../../src/modules/ai/vector/config.js'
import { createSync } from '../../src/modules/ai/vector-sync.js'
import type { CurrentSource } from '../../src/modules/ai/vector-source.js'
import type { Space } from '../../src/modules/ai/vector/types.js'
import { faceSpace, fakeStore, imageSpace, loadVectorCatalog, sourceFor, substitute } from './vector-fixture.js'

beforeAll(loadVectorCatalog)

type Fixture = { source?: CurrentSource; space: Space; state?: string; demand?: Space[] }

function install(fixture: Fixture) {
  const { space } = fixture
  const originalId = fixture.source?.id ?? 'result-deleted'
  const events: string[] = []
  const address = { resultId: originalId, ownerId: 'owner-1', profileId: space.profileId, collection: space.collection }
  const execute = async (query: TemplateStringsArray) => {
    const sql = query.join('?')
    if (sql.includes('INSERT INTO ai_vector_entries')) {
      fixture.state = 'pending'
      events.push('pending')
    } else if (sql.includes('UPDATE ai_vector_entries e SET e.state = ?')) {
      events.push('commit-attempt')
      assert.ok(sql.includes('op.scope_epoch = ?'))
      if (!fixture.source) return 0
      fixture.state = 'indexed'
    } else if (sql.includes('INSERT IGNORE INTO ai_vector_entries')) {
      fixture.state ??= 'pending'
      events.push('preserve')
    } else if (sql.includes("SET e.state = 'cleanup'")) {
      if (fixture.source) return 0
      fixture.state = 'cleanup'
    } else if (sql.includes('DELETE e FROM ai_vector_entries')) {
      fixture.state = undefined
      events.push('delete-checkpoint')
    } else if (sql.includes('UPDATE ai_owner_profiles')) {
      events.push('finish-erase')
    }
    return 1
  }
  const work = { id: originalId, userId: address.ownerId, profileId: address.profileId }
  substitute(prisma, {
    $executeRaw: execute,
    $transaction: async (callback: (tx: { $executeRaw: typeof execute }) => Promise<number>) =>
      await callback({ $executeRaw: execute }),
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      const sql = query.join('?')
      if (sql.includes('SELECT DISTINCT r.profile_id')) return fixture.demand ?? (fixture.source ? [{ profileId: work.profileId }] : [])
      if (sql.includes('WITH wanted')) {
        const profiles = values.flatMap(value => value && typeof value === 'object' && 'values' in value && Array.isArray(value.values) ? value.values : [])
        return fixture.source && fixture.state !== 'indexed' && profiles.includes(work.profileId) ? [work] : []
      }
      if (sql.includes('SELECT e.result_id AS id')) {
        assert.ok(sql.includes('NOT EXISTS'))
        return !fixture.source && fixture.state ? [work] : []
      }
      if (sql.includes('r.completed_at AS completedAt')) return fixture.source ? [fixture.source] : []
      assert.fail(`unexpected query ${sql}`)
    },
  })
  substitute(prisma.aiVectorEntry, {
    findUnique: async () => fixture.state ? { ...address, userId: address.ownerId } : null,
    updateMany: async () => { fixture.state = 'pending'; events.push('recovery'); return { count: 1 } },
  })
  return { events, address }
}

test('vector is opt-in and a malformed optional configuration does not start indexing', () => {
  assert.equal(vectorConfig({}), undefined)
  spyOn(console, 'warn').mockImplementation(() => {})
  assert.equal(vectorConfig({ AI_VECTOR_ENABLED: 'true' }), undefined)
})

test('missing local profile metadata does not erase an eligible result or its checkpoint', async () => {
  const fixture = { space: faceSpace, source: sourceFor(faceSpace), state: 'indexed' }
  install(fixture)
  const store = fakeStore({
    async inspect() { assert.fail('unknown profile provisioned') },
    async remove() { assert.fail('known checkpoint removed solely due to local configuration') },
  })
  await createSync({ spaces: [], store, intervalMs: 1000 })()
  assert.equal(fixture.state, 'indexed')
})

test('missing or empty collection rebuilds without a worker; another profile can be offline', async () => {
  const fixture = { space: imageSpace, source: sourceFor(imageSpace), state: 'indexed', demand: [faceSpace, imageSpace] }
  const { events } = install(fixture)
  const store = fakeStore({
    async inspect(space) {
      if (space.profileId === faceSpace.profileId) return { state: 'offline', points: null }
      return { state: 'ready', points: 0 }
    },
    async ensure(space) { assert.equal(space.profileId, imageSpace.profileId); events.push('ensure') },
    async replace({ points }) { assert.equal(points.length, 1); events.push('upsert') },
  })
  await createSync({ spaces: [faceSpace, imageSpace], store, intervalMs: 1000 })()
  assert.deepEqual(events, ['recovery', 'ensure', 'pending', 'upsert', 'commit-attempt'])
  assert.equal(fixture.state, 'indexed')
})

test('a lost write acknowledgment leaves durable owner/profile/result cleanup independent of the registry', async () => {
  const fixture: Fixture = { space: imageSpace, source: sourceFor(imageSpace) }
  const { events, address } = install(fixture)
  const store = fakeStore({
    async replace() {
      assert.equal(fixture.state, 'pending')
      fixture.source = undefined
      throw new Error('remote may have stored vectors')
    },
    async remove(intent) { assert.deepEqual(intent, address); events.push('remove') },
  })
  await createSync({ spaces: [imageSpace], store, intervalMs: 1000 })()
  assert.deepEqual(events, ['pending', 'preserve'])
  await createSync({ spaces: [], store, intervalMs: 1000 })()
  assert.deepEqual(events, ['pending', 'preserve', 'remove', 'delete-checkpoint', 'finish-erase'])
  assert.equal(fixture.state, undefined)
})

test('failed post-I/O CAS restores a missing intent after another lease has removed it', async () => {
  const fixture: Fixture = { space: imageSpace, source: sourceFor(imageSpace) }
  const { events } = install(fixture)
  const store = fakeStore({ async replace() { fixture.source = undefined; fixture.state = undefined } })
  await createSync({ spaces: [imageSpace], store, intervalMs: 1000 })()
  assert.deepEqual(events, ['pending', 'commit-attempt', 'preserve'])
  assert.equal(fixture.state, 'pending')
})

test('offline cleanup cannot delete the only durable checkpoint or finish an erase', async () => {
  const fixture: Fixture = { space: imageSpace, state: 'indexed' }
  const { events } = install(fixture)
  const store = fakeStore({ async remove() { throw new Error('offline') } })
  await createSync({ spaces: [], store, intervalMs: 1000 })()
  assert.deepEqual(events, [])
  assert.ok(fixture.state)
})

afterEach(() => { mock.restore() })
