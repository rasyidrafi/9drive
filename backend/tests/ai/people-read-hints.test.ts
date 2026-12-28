import { test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Tx } from '../../src/modules/ai/people-repository.js'
import { takeThumbnailHints } from '../../src/modules/ai/people-thumbnail-hints.js'
import { readPeoplePage } from '../../src/modules/ai/people/read.js'

test('people page hints only selected nonempty visible covers without changing the page', async () => {
  const row = (id: string, coverId: string | null) => ({
    total: 3n, id, kind: 'cluster', identityId: null, name: null, photoCount: 1n,
    hidden: 0, provisional: 0, manualCover: 0, coverId,
    members: [{ clusterId: id, profileId: 'profile' }],
  })
  const rows = [row('one', 'selected-cover'), row('two', null), row('three', '')]
  const tx = {
    user: { findFirst: async () => ({ aiVectorPolicy: { face: true }, aiPeopleState: { enabled: true, revision: 8 } }) },
    $queryRaw: async () => rows,
  } as unknown as Tx
  const options = { userId: 'hint-owner', limit: 3, offset: 0, mode: 'unified', hidden: false, query: '' } as const
  const visible = await readPeoplePage(tx, options)
  assert.deepEqual(visible, {
    revision: 8, total: 3, items: rows.map(({ total: _total, members: _members, ...card }) => ({
      ...card, photoCount: 1, hidden: false, provisional: false, manualCover: false,
      clusterIds: [card.id], profileIds: ['profile'],
    })),
  })
  assert.deepEqual(takeThumbnailHints(10), [{ userId: 'hint-owner', id: 'selected-cover' }])
  assert.deepEqual(await readPeoplePage(tx, { ...options, userId: 'hidden-owner', hidden: true }), visible)
  assert.deepEqual(takeThumbnailHints(10), [])
})
