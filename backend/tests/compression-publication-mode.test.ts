import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@127.0.0.1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const sourceDigest = 'a'.repeat(64)
const outputDigest = 'b'.repeat(64)
const changes: { kind: string; data: Record<string, unknown> }[] = []
let authorized = true
const tx = {
  registeredWorker: { findFirst: async () => authorized ? { compressionGrants: ['video.compress'] } : null },
  compressionJob: { updateMany: async ({ data }: { data: Record<string, unknown> }) => { changes.push({ kind: 'job', data }); return { count: 1 } } },
  storageAccount: { updateMany: async () => ({ count: 1 }) },
  compressionQuotaRefresh: { upsert: async () => ({}) },
  compressionObject: { updateMany: async ({ data }: { data: Record<string, unknown> }) => { changes.push({ kind: 'object', data }); return { count: 1 } } },
}
mock.module('../src/modules/workers/runtime.js', () => ({ workerTransaction: async (fn: (tx: unknown) => unknown) => await fn(tx) }))
mock.module('../src/modules/compression/auth.js', () => ({ lockWorker: async () => true, parseStoredTasks: (value: string[]) => value }))
mock.module('../src/modules/compression/transfer.js', () => ({
  staged: async () => ({ etag: '"output"', session: 'session' }), completedDigest: () => outputDigest,
  leaseWhere: () => ({}), hasValue: (value: unknown) => typeof value === 'string' && value !== '',
}))
mock.module('../src/modules/compression/provider.js', () => ({
  current: () => {}, conflict: () => { throw new Error('conflict') },
  outputPin: (info: { etag: string }) => info.etag,
  sameOutputPin: (pin: string, info: { etag: string }) => pin === info.etag,
  inspectSource: async () => ({ etag: '"source"', id: 'source' }),
  inspectOutput: async () => ({ etag: '"output"', size: 20n }),
}))
const { handoffValidated } = require('../src/modules/compression/worker-proof.js') as typeof import('../src/modules/compression/worker-proof.js')
const base = { id: 'job', userId: 'owner', workerId: 'worker', sourceVersion: 'source-version', task: 'video.compress',
  sourceEtag: '"source"', objectId: 'output', outputEtag: '"output"', outputBytes: 20n, outputMime: 'video/mp4',
  status: 'leased', sha256: outputDigest, file: { contentSha256: sourceDigest, pendingSha256: null } }
const proof = { sourceDigest, outputDigest, credentialHash: 'credential', repaired: false, normalized: false }

test('both automatic and review modes stage a verified upload before any replacement', async () => {
  for (const mode of ['replace-v2', 'review']) {
    changes.length = 0
    await handoffValidated({ ...base, mode } as never, proof)
    assert.equal(changes[0]?.data.status, 'review')
    assert.equal(changes[0]?.data.mode, mode)
    assert.equal(changes[1]?.data.state, 'staged')
  }
})

test('incomplete and unauthorized outputs never replace the original', async () => {
  changes.length = 0
  await assert.rejects(handoffValidated({ ...base, mode: 'replace-v2' } as never, { ...proof, partialFrames: 1 }))
  authorized = false
  try { await assert.rejects(handoffValidated({ ...base, mode: 'replace-v2' } as never, proof)) }
  finally { authorized = true }
  assert.equal(changes.length, 0)
})

test('legacy policy without delete confirmation stages for explicit review', async () => {
  changes.length = 0
  await handoffValidated({ ...base, mode: 'replace' } as never, proof)
  assert.equal(changes[0]?.data.mode, 'review')
  assert.equal(changes[1]?.data.state, 'staged')
})
