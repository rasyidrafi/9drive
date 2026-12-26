import assert from 'node:assert/strict'
import test from 'node:test'
import { prisma } from '../../src/config/prisma.js'
import { parseSpaces } from '../../src/modules/ai/vector/points.js'
import { vectorConfig } from '../../src/modules/ai/vector/config.js'
import { createSync } from '../../src/modules/ai/vector-sync.js'
import type { Store } from '../../src/modules/ai/vector/types.js'

const profile = { task: 'image.embedding', modelId: 'test', modelRevision: 'v1', dimension: 2 }
const spaces = parseSpaces([profile])

test('vector services are opt-in and an invalid configuration does not stop the worker plane', t => {
  const env = { AI_VECTOR_SPACES: JSON.stringify([profile]), AI_QDRANT_URL: 'http://qdrant:6333', AI_QDRANT_API_KEY: 'test' }
  assert.equal(vectorConfig(env), undefined)
  const enabled = { ...env, AI_VECTOR_ENABLED: 'true' }
  assert.deepEqual(vectorConfig(enabled)?.spaces, spaces)
  t.mock.method(console, 'warn', () => {})
  for (const change of [{ AI_VECTOR_SPACES: '[]' }, { AI_QDRANT_API_KEY: '' }, { AI_VECTOR_INTERVAL_MS: '0' }, { AI_QDRANT_URL: 'file:///tmp' }]) {
    assert.equal(vectorConfig({ ...enabled, ...change }), undefined)
  }
})

test('a lost write acknowledgement followed by source deletion still leaves resumable cleanup intent', async t => {
  const job = { ...profile, id: 'job', userId: 'owner', fileId: 'file', updatedAt: new Date(), result: { vector: [1, 0] } }
  let exists = true
  let intent: { state: string; collection: string } | undefined
  const writes: number[] = []
  const store: Store = {
    async collections() { return [spaces[0].collection] }, async ensure() {}, async healthy() { return true },
    async replace({ jobId: id, points }) {
      assert.equal(id, job.id)
      assert.equal(intent?.state, 'pending')
      writes.push(points.length)
      if (exists) throw new Error('ACK lost')
    },
    async search() { throw new Error('unexpected search') }, async drop() { throw new Error('unexpected drop') },
  }
  function substitute(target: object, key: string, value: unknown) {
    const original = Reflect.get(target, key)
    Reflect.set(target, key, value)
    t.after(() => Reflect.set(target, key, original))
  }
  substitute(prisma, '$executeRaw', async () => 1)
  substitute(prisma, '$queryRaw', async (sql: TemplateStringsArray) => sql[0].includes('WITH wanted') ? [job] : exists ? [job] : [])
  substitute(prisma.aiVectorEntry, 'findMany', async () => [])
  substitute(prisma.aiVectorEntry, 'findUnique', async () => intent)
  substitute(prisma.aiVectorEntry, 'upsert', async ({ create }: { create: typeof intent }) => { intent = create })
  substitute(prisma.aiVectorEntry, 'deleteMany', async () => { intent = undefined })
  const config = { store, spaces, intervalMs: 1000 }
  await assert.rejects(createSync(config)(), /ACK lost/)
  exists = false
  await createSync(config)()
  assert.deepEqual(writes, [1, 0])
  assert.equal(intent, undefined)
})
