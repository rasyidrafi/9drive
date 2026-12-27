import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { prisma } from '../../src/config/prisma.js'
import { vectorConfig } from '../../src/modules/ai/vector/config.js'
import { runVectorIndexer } from '../../src/modules/ai/vector/indexer.js'
import { parseSpaces } from '../../src/modules/ai/vector/points.js'
import { startSync } from '../../src/modules/ai/vector-sync.js'
import type { Store, VectorConfig } from '../../src/modules/ai/vector/types.js'

const profile = { task: 'image.embedding', modelId: 'test', modelRevision: 'v1', dimension: 2 }
const spaces = parseSpaces([profile])
const WAIT_TURNS = 100
const STOP_SETTLE_MS = 20

function substitute(t: TestContext, target: object, key: string, value: unknown) {
  const original = Reflect.get(target, key)
  Reflect.set(target, key, value)
  t.after(() => { Reflect.set(target, key, original) })
}

async function waitFor(predicate: () => boolean) {
  for (let turn = 0; turn < WAIT_TURNS; turn++) {
    if (predicate()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail('condition did not settle')
}

function installSyncFixture(t: TestContext) {
  const state = { collectionScans: 0, ensured: 0, leaseDeletes: 0 }
  const store: Store = {
    async collections() { state.collectionScans += 1; return [spaces[0].collection] },
    async ensure() { state.ensured += 1 },
    async healthy() { return true },
    async replace() { throw new Error('unexpected replace') },
    async search() { throw new Error('unexpected search') },
    async drop() { throw new Error('unexpected drop') },
  }
  const config: VectorConfig = { spaces, store, intervalMs: 1000 }
  substitute(t, prisma, '$executeRaw', async (sql: TemplateStringsArray) => {
    if (sql.join('?').includes('DELETE FROM ai_vector_leases')) state.leaseDeletes += 1
    return 1
  })
  substitute(t, prisma, '$queryRaw', async () => [])
  substitute(t, prisma.aiVectorEntry, 'findMany', async () => [])
  return { config, state }
}

test('indexing mode defaults to embedded and rejects unknown values without touching inline config', t => {
  const base = {
    AI_VECTOR_ENABLED: 'true',
    AI_VECTOR_SPACES: JSON.stringify([profile]),
    AI_QDRANT_URL: 'http://qdrant:6333',
    AI_QDRANT_API_KEY: 'test',
  }
  assert.equal(vectorConfig(base)?.indexingMode, 'embedded')
  assert.equal(vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'embedded' })?.indexingMode, 'embedded')
  const dedicated = vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'dedicated' })
  assert.equal(dedicated?.indexingMode, 'dedicated')
  assert.deepEqual(dedicated?.spaces, spaces)
  t.mock.method(console, 'warn', () => {})
  assert.equal(vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'unknown' }), undefined)
})

test('inline sync startup stops scheduling after shutdown', async t => {
  const { config, state } = installSyncFixture(t)
  const running = startSync(config)
  await waitFor(() => state.leaseDeletes > 0)
  assert.equal(state.collectionScans, 1)
  assert.equal(state.ensured, 1)
  await running.stop()
  await delay(STOP_SETTLE_MS)
  assert.equal(state.collectionScans, 1)
  assert.equal(state.leaseDeletes, 1)
})

test('dedicated indexer syncs until aborted and refuses missing configuration', async t => {
  await assert.rejects(runVectorIndexer({ config: undefined }), /configuration is unavailable/)
  const { config, state } = installSyncFixture(t)
  const stop = new AbortController()
  const running = runVectorIndexer({ config, signal: stop.signal })
  await waitFor(() => state.leaseDeletes > 0)
  stop.abort()
  await running
  assert.equal(state.collectionScans, 1)
  assert.equal(state.leaseDeletes, 1)
})
