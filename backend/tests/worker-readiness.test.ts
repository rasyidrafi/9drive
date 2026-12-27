import assert from 'node:assert/strict'
import { test } from 'node:test'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { assessReadiness, ownerReadiness } = require('../src/modules/workers/readiness.js') as typeof import('../src/modules/workers/readiness.js')
type Inputs = Parameters<typeof assessReadiness>[0]

function fixture(): Inputs {
  return {
    workers: [], now: new Date('2026-01-01T00:00:00Z'),
    media: { imageEnabled: true, videoEnabled: true, imageRouting: 'prefer-external', videoRouting: 'prefer-external' },
    processingTasks: ['ai.preview', 'people.thumbnail', 'people.grouping'],
    aiTasks: ['face.analysis'],
    routing: {
      'image.compress': { mode: 'prefer-external' }, 'video.compress': { mode: 'prefer-external' },
      'ai.preview': { mode: 'external-only' }, 'people.thumbnail': { mode: 'external-only' },
      'people.grouping': { mode: 'external-only' }, 'face.analysis': { mode: 'external-only' },
    },
  }
}

test('readiness requires live external grants, routes and preview dependencies', () => {
  const input = fixture()
  input.workers.push({
    id: 'external', managed: false,
    processing: { online: true, concurrency: 1, grants: ['ai.preview', 'people.thumbnail', 'people.grouping'], advertisedTasks: ['people.thumbnail', 'people.grouping'] },
    ai: { online: true, concurrency: 1, grants: [{ task: 'face.analysis', modelId: 'model', modelRevision: 'v1' }] },
    media: null, compression: null,
  } as Inputs['workers'][number])
  let result = assessReadiness(input)
  assert.equal(result.find(row => row.task === 'face.analysis')?.reason, 'Dependency ai.preview is not ready')
  assert.equal(result.find(row => row.task === 'people.grouping')?.ready, false)
  input.workers[0].processing!.advertisedTasks.push('ai.preview')
  result = assessReadiness(input)
  assert.equal(result.find(row => row.task === 'people.grouping')?.ready, true)
  input.routing['ai.preview'] = { mode: 'specific', workerId: 'other' }
  assert.equal(assessReadiness(input).find(row => row.task === 'face.analysis')?.ready, false)
  input.workers[0].managed = true
  assert.equal(assessReadiness(input).find(row => row.task === 'people.thumbnail')?.ready, false)
})

test('owner readiness uses compression policy independently of worker routing', async () => {
  let rule: { mode: string; workerId?: string } | undefined
  const db = {
    workerPolicy: { findUnique: async () => ({ routing: JSON.stringify({ 'image.compress': { mode: 'builtin-only' } }) }) },
    compressionPolicy: { findUnique: async ({ where }: { where: { userId: string } }) => {
      assert.equal(where.userId, 'owner')
      return rule ? { routing: JSON.stringify({ 'image.compress': rule }) } : null
    } },
    mediaPolicy: { findUnique: async () => null },
    registeredWorker: { findMany: async () => [{ id: 'external', credentialHash: 'test' }] },
  } as unknown as Parameters<typeof ownerReadiness>[1]
  const workers = [{
    id: 'external', managed: false, ai: null, media: null, processing: null,
    compression: { online: true, concurrency: 1, cooldownUntil: null, grants: ['image.compress'], advertisedTasks: ['image.compress'] },
  }] as Inputs['workers']
  async function ready() {
    const result = await ownerReadiness({ userId: 'owner', workers }, db)
    return result.tasks.find(entry => entry.task === 'image.compress')?.ready
  }
  assert.equal(await ready(), true)
  rule = { mode: 'builtin-only' }
  assert.equal(await ready(), false)
  rule = { mode: 'specific', workerId: 'other' }
  assert.equal(await ready(), false)
  rule = { mode: 'specific', workerId: 'external' }
  assert.equal(await ready(), true)
})

test('AI-disabled inventory has no AI or People tasks', () => {
  const input = fixture()
  input.processingTasks = ['image.rendition', 'video.rendition', 'video.frame']
  input.aiTasks = []
  input.media.imageEnabled = false
  const rows = assessReadiness(input)
  assert.equal(rows.length, 7)
  assert.equal(rows[0].reason, 'Task disabled by owner policy')
  assert.ok(rows.every(row => !row.task.startsWith('ai.') && !row.task.startsWith('people.')))
})

test('grouping resolves the transitive preview dependency regardless of task order', () => {
  const input = fixture()
  input.processingTasks = ['people.grouping', 'people.thumbnail', 'ai.preview']
  input.workers.push({
    id: 'external', managed: false, media: null, compression: null,
    processing: { online: true, concurrency: 1, grants: ['people.grouping'], advertisedTasks: ['people.grouping'] },
    ai: { online: true, concurrency: 1, grants: [{ task: 'face.analysis', modelId: 'model', modelRevision: 'v1' }] },
  } as Inputs['workers'][number])
  const rows = assessReadiness(input)
  assert.equal(rows.find(row => row.task === 'face.analysis')?.reason, 'Dependency ai.preview is not ready')
  assert.equal(rows.find(row => row.task === 'people.grouping')?.reason, 'Dependency face.analysis is not ready')
})
