import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { runChoices, registeredForTask, createMachineLearningApi } from '../../src/modules/ai/machine-learning.ts'

test('worker API uses external registration endpoints and exposes no built-in management', async () => {
  const calls = []
  const api = createMachineLearningApi(async (path, options) => { calls.push([path, options]); return { workers: [] } })
  const { signal } = new AbortController()
  await api.externalWorkers(signal)
  assert.equal(calls[0][0], '/system/ai/workers?external=true')
  assert.equal(calls[0][1].signal, signal)
  assert.equal('builtins' in api, false)
  assert.equal('setBuiltin' in api, false)
})

test('registered workers are counted once per task, including paused but not pending or revoked workers', () => {
  const task = 'image.ocr'
  const workers = ['active', 'paused', 'pending', 'revoked'].map(status => ({ status, grants: [{ task }, { task }] }))
  assert.deepEqual(registeredForTask(task, workers), workers.slice(0, 2))
  assert.deepEqual(registeredForTask('image.caption', workers), [])
})

const worker = (id, grant) => ({ id, name: id, status: 'active', online: true, grants: [grant] })
test('Run tasks always shows six rows, counts live workers once and queues by task', () => {
  const grant = { task: 'image.ocr', modelId: 'OCR', modelRevision: '1' }
  const one = worker('a', grant)
  const rows = runChoices({
    workers: [{ ...one, grants: [grant, grant] }, { ...one, status: 'paused' },
      { ...one, online: false }],
    profiles: [],
  })
  assert.equal(rows.length, 6)
  assert.equal(rows.filter(r => r.target).length, 1)
  const row = rows.find(r => r.target)
  assert.equal(row.badge, '1 online')
  assert.deepEqual(row.target, { grant: { task: 'image.ocr' } })
  assert.equal(runChoices({ workers: [one, worker('b', grant)], profiles: [] }).find(r => r.target).badge, '2 online')
})
for (const task of ['image.embedding', 'face.analysis']) test(`Run tasks chooses an exact worker per approved available ${task} profile`, () => {
  const grant = { task, modelId: 'demo', modelRevision: 'v1' }
  const profile = { ...grant, id: 'p1', label: 'Profile', approved: true, disposition: 'available' }
  const archived = { ...profile, id: 'p0', modelRevision: 'v0', disposition: 'archived' }
  const wrong = [worker('different', { ...grant, modelId: 'Demo' }), worker('older', { ...grant, modelRevision: 'v0' })]
  const choices = (workers, profiles) => runChoices({ workers, profiles }).filter(r => r.task === task)
  assert.ok(choices(wrong, [profile, archived]).every(choice => choice.target === undefined))
  assert.equal(choices([worker('a', grant)], [])[0].target, undefined)
  const active = [...wrong, worker('a', grant), worker('b', grant)]
  const matches = choices(active, [archived, profile])
  assert.equal(matches[0].badge, 'archived')
  assert.deepEqual(matches.slice(1).map(choice => choice.target), [
    { workerId: 'a', profileId: profile.id, grant }, { workerId: 'b', profileId: profile.id, grant },
  ])
  assert.deepEqual(choices(active, [profile]).map(choice => choice.target.workerId), ['a', 'b'])
})
