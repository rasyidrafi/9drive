import { afterAll, mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import express from 'express'

const ownerId = '11111111-1111-4111-8111-111111111111'
const id = 'a'.repeat(64)
const faceReads: any[] = []
const actions: any[] = []
const revisions: number[] = []

mock.module('../../src/config/prisma.js', () => ({
  prisma: {
    $transaction: async (run: (tx: unknown) => unknown) => await run({
      aiPeopleState: { update: async ({ data }: any) => { revisions.push(data.revision.increment) } },
    }),
  },
}))
mock.module('../../src/middleware/auth.middleware.js', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
  authenticatedUser: () => ({ id: ownerId }),
}))
mock.module('../../src/middleware/private-response.middleware.js', () => ({
  privateResponse: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))
mock.module('../../src/modules/ai/admin-workers.js', () => ({ listWorkers: async () => [] }))
mock.module('../../src/modules/ai/people-repository.js', () => ({
  conflict: () => new Error('conflict'),
  locked: () => new Error('locked'),
  writer: async () => ({ enabled: true, indexing: true }),
}))
mock.module('../../src/modules/ai/people-thumbnail-cache.js', () => ({
  peopleThumbnailCache: { getForFace: async () => Buffer.alloc(0), getReadyForFace: async () => null },
}))
mock.module('../../src/modules/ai/people-thumbnail-delivery.js', () => ({ deliverPeopleThumbnail: () => undefined }))
mock.module('../../src/modules/ai/people-thumbnail-hints.js', () => ({ hintVisibleCovers: () => undefined }))
mock.module('../../src/modules/ai/people/frame-actions.js', () => ({
  editFrameFace: async () => null,
  frameFaceAction: { safeParse: () => ({ success: false }) },
}))
mock.module('../../src/modules/ai/people/identity-edits.js', () => ({
  editPeople: async (_tx: unknown, input: { action: unknown }) => { actions.push(input.action) },
}))
mock.module('../../src/modules/ai/people/identity-scopes.js', () => ({
  changePeopleScope: async () => undefined,
  peopleStatus: async () => ({}),
  setPeopleEnabled: async () => undefined,
}))
mock.module('../../src/modules/ai/people/link-preview.js', () => ({ previewLink: async () => ({}) }))
mock.module('../../src/modules/ai/people/read.js', () => ({
  readFacesPage: async (_tx: unknown, options: unknown) => {
    faceReads.push(options)
    return { revision: 7, total: 0, person: null, items: [] }
  },
  readPeoplePage: async () => ({ revision: 7, total: 0, items: [] }),
}))
mock.module('../../src/modules/ai/people/detached.js', () => ({
  deleteDetachedIdentity: async () => ({}), searchDetachedIdentities: async () => ({}),
}))

const { peopleRouter } = await import('../../src/modules/ai/people.routes.js')
const app = express()
app.use(express.json())
app.use('/people', peopleRouter({} as Parameters<typeof peopleRouter>[0]))
const server = app.listen(0, '127.0.0.1')
await new Promise<void>(resolve => server.once('listening', resolve))
const address = server.address()
assert.ok(address && typeof address !== 'string')
const base = `http://127.0.0.1:${address.port}/people`
afterAll(async () => {
  server.closeAllConnections?.()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})

test('the shared faces and actions routes forward ignored views and dispositions', async () => {
  const listing = await fetch(`${base}/faces?view=ignored&offset=10&limit=5`)
  assert.equal(listing.status, 200)
  assert.equal(faceReads.length, 1)
  assert.deepEqual(faceReads[0], { view: 'ignored', offset: 10, limit: 5, userId: ownerId })

  for (const type of ['ignore', 'restore'] as const) {
    const response = await fetch(`${base}/actions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 7, action: { type, ids: [id] } }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { revision: 8 })
  }
  assert.deepEqual(actions, [{ type: 'ignore', ids: [id] }, { type: 'restore', ids: [id] }])
  assert.deepEqual(revisions, [1, 1])
})
