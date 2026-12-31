import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { createWorkspaceRefresh } from '../src/layouts/workspace-refresh.ts'

test('bursts never abort an active workspace refresh and produce one trailing request', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const requests = []
  const refresh = createWorkspaceRefresh(async signal => {
    requests.push(signal)
    if (requests.length === 1) await first.promise
    else second.resolve()
  })
  refresh.request()
  for (let index = 0; index < 20; index++) refresh.request()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].aborted, false)
  first.resolve()
  await second.promise
  assert.equal(requests.length, 2)
  refresh.dispose()
  refresh.request()
  assert.equal(requests[1].aborted, true)
  assert.equal(requests.length, 2)
})
