import { afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { prisma } from '../../src/config/prisma.js'
import { getProfile, loadHistoricalProfiles, profileDigest, profiles } from '../../src/modules/ai/profiles.js'
import { vectorConfig } from '../../src/modules/ai/vector/config.js'
import { runVectorIndexer } from '../../src/modules/ai/vector/indexer.js'
import { startSync } from '../../src/modules/ai/vector-sync.js'
import type { VectorConfig } from '../../src/modules/ai/vector/types.js'
import { fakeStore, imageSpace, loadVectorCatalog, substitute } from './vector-fixture.js'

const spaces = [imageSpace]
const WAIT_TURNS = 100
const STOP_SETTLE_MS = 20

beforeAll(loadVectorCatalog)

async function waitFor(predicate: () => boolean) {
  for (let turn = 0; turn < WAIT_TURNS; turn++) {
    if (predicate()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.fail('condition did not settle')
}

function installSyncFixture() {
  const state = { collectionScans: 0, ensured: 0, leaseDeletes: 0 }
  const store = fakeStore({
    async inspect() { state.collectionScans += 1; return { state: 'ready', points: 1 } },
    async ensure() { state.ensured += 1 },
    async healthy() { return true },
    async replace() { throw new Error('unexpected replace') },
    async search() { throw new Error('unexpected search') },
    async remove() { throw new Error('unexpected removal') },
  })
  const config: VectorConfig = { spaces, store, intervalMs: 1000 }
  substitute(prisma, {
    $executeRaw: async (sql: TemplateStringsArray) => {
      if (sql.join('?').includes('DELETE FROM ai_vector_leases')) state.leaseDeletes += 1
      return 1
    },
    $queryRaw: async (sql: TemplateStringsArray) => sql.join('?').includes('SELECT DISTINCT r.profile_id')
      ? [{ profileId: imageSpace.profileId }] : [],
  })
  return { config, state }
}

test('indexing mode defaults to embedded and rejects unknown values without touching inline config', () => {
  const base = {
    AI_VECTOR_ENABLED: 'true',
    AI_QDRANT_URL: 'http://qdrant:6333',
    AI_QDRANT_API_KEY: 'test',
  }
  assert.equal(vectorConfig(base)?.indexingMode, 'embedded')
  assert.equal(vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'embedded' })?.indexingMode, 'embedded')
  const dedicated = vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'dedicated' })
  assert.equal(dedicated?.indexingMode, 'dedicated')
  assert.deepEqual(dedicated?.spaces.find(space => space.profileId === imageSpace.profileId), imageSpace)
  spyOn(console, 'warn').mockImplementation(() => {})
  assert.equal(vectorConfig({ ...base, AI_VECTOR_INDEXING_MODE: 'unknown' }), undefined)
})

test('inline sync startup stops scheduling after shutdown', async () => {
  const { config, state } = installSyncFixture()
  const running = startSync(config)
  await waitFor(() => state.leaseDeletes > 0)
  assert.equal(state.collectionScans, 1)
  assert.equal(state.ensured, 1)
  await running.stop()
  await delay(STOP_SETTLE_MS)
  assert.equal(state.collectionScans, 1)
  assert.equal(state.leaseDeletes, 1)
})

test('dedicated indexer syncs until aborted and refuses missing configuration', async () => {
  await assert.rejects(runVectorIndexer({ config: undefined }), /configuration is unavailable/)
  const { config, state } = installSyncFixture()
  const stop = new AbortController()
  const running = runVectorIndexer({ config, signal: stop.signal })
  await waitFor(() => state.leaseDeletes > 0)
  stop.abort()
  await running
  assert.equal(state.collectionScans, 1)
  assert.equal(state.leaseDeletes, 1)
})

test('the vector config getter retains persisted historical spaces after retirement', async () => {
  const config = vectorConfig({ AI_VECTOR_ENABLED: 'true', AI_QDRANT_URL: 'http://qdrant:6333', AI_QDRANT_API_KEY: 'test' })
  assert.ok(config)
  const rows = profiles().map(({ id, ...spec }) => ({
    id, task: spec.task, modelId: spec.modelId, modelRevision: spec.modelRevision, spec, specDigest: profileDigest(spec),
  }))
  substitute(prisma.aiProfile, { findMany: async () => rows })
  const original = process.env.AI_PROFILES
  onTestFinished(() => {
    if (original === undefined) delete process.env.AI_PROFILES
    else process.env.AI_PROFILES = original
  })
  process.env.AI_PROFILES = '[]'
  await loadHistoricalProfiles()
  assert.equal(getProfile(imageSpace.profileId), undefined)
  assert.deepEqual(config.spaces.find(space => space.profileId === imageSpace.profileId), imageSpace)
})

afterEach(() => { mock.restore() })
