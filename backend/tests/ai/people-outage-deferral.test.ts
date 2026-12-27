import assert from 'node:assert/strict'
import test from 'node:test'
import { GroupingDispatchError } from '../../src/modules/ai/people-remote.js'
import { gatherAvailable } from '../../src/modules/ai/people/grouping-deferral.js'
import { defer, targets, type Target } from '../../src/modules/ai/people/work.js'
import type { Tx } from '../../src/modules/ai/people-repository.js'

test('dispatch failures defer only affected targets; null proposals remain valid', async () => {
  const visited: string[] = []
  const result = await gatherAvailable(['outage', 'unassigned', 'null-proposal'], async target => {
    visited.push(target)
    if (target === 'outage') throw new GroupingDispatchError(new Error('offline'))
    return { target, proposal: null }
  })
  assert.deepEqual(visited, ['outage', 'unassigned', 'null-proposal'])
  assert.deepEqual(result.deferred, ['outage'])
  assert.deepEqual(result.ready.map(row => row.target), ['unassigned', 'null-proposal'])
  await assert.rejects(gatherAvailable(['bad'], async () => { throw new Error('invalid evidence') }), /invalid evidence/)
})

test('work selection orders due retries fairly and deferral is conditional and durable', async () => {
  const queries: string[] = []
  let updated = 1
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => { queries.push(strings.join('?')); return [] },
    $executeRaw: async (strings: TemplateStringsArray) => { queries.push(strings.join('?')); return updated },
  } as unknown as Tx
  await targets(tx, 'owner')
  assert.match(queries[0], /ready_at <= CURRENT_TIMESTAMP\(3\)/)
  assert.match(queries[0], /ORDER BY w\.ready_at,w\.pass,w\.face_id/)
  const target: Target = { id: 'face', jobId: 'job', revision: 2, pass: 0 }
  await defer(tx, { userId: 'owner', batch: [target] })
  assert.match(queries[1], /UPDATE ai_people_work SET ready_at=TIMESTAMPADD/)
  assert.match(queries[1], /revision=\? AND pass=\? AND ready_at <= CURRENT_TIMESTAMP/)
  updated = 0
  await assert.rejects(defer(tx, { userId: 'owner', batch: [target] }), /rescheduled/)
})
