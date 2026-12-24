import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// api.ts imports @/lib/api; bundle it like the other frontend tests so the
// alias and import.meta.env resolve without a dev server.
const entry = 'people-api-test-entry'
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}` ? `export * from '@/modules/ai/people/api'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const {
  PEOPLE_PAGE_SIZE, clampOffset, createPeopleApi, errorStatus, faceDateLabel, faceThumbnailPath, facesPath,
  groupFacesByFile, isStaleError, peoplePath, personLabel, pruneFaceSelection, root,
  selectedFaces, toggleFaceSelection, uniqueFileIds,
} = await import(`data:text/javascript;base64,${Buffer.from(output.find((item) => item.type === 'chunk').code).toString('base64')}`)

const person = (overrides = {}) => ({
  id: 'person-1', name: 'Andi', hidden: false, coverId: 'face-cover', photoCount: 3, manualCover: false, ...overrides,
})
const face = (overrides = {}) => ({
  id: 'face-1', fileId: 'file-1', personId: null, confirmed: false, suggestion: null,
  date: '2026-01-02T03:04:05.000Z', slot: 0, ...overrides,
})

test('people and face list paths keep hidden, search, view and paging explicit', () => {
  assert.equal(root, '/system/ai/people')
  assert.equal(PEOPLE_PAGE_SIZE, 40)
  assert.equal(peoplePath(false, ' andi ', 0), '/system/ai/people/people/search?hidden=0&offset=0&limit=40')
  assert.equal(peoplePath(true, '', 80, 20), '/system/ai/people/people?hidden=1&offset=80&limit=20')
  assert.equal(facesPath('review', null, 0), '/system/ai/people/faces?view=review&offset=0&limit=40')
  assert.equal(facesPath('unassigned', null, 40), '/system/ai/people/faces?view=unassigned&offset=40&limit=40')
  assert.equal(facesPath('person', 'p/1', 0), '/system/ai/people/faces?view=person&offset=0&limit=40&personId=p%2F1')
  assert.throws(() => facesPath('person', null, 0), /person is required/i)
  assert.equal(faceThumbnailPath('face/1'), '/system/ai/people/faces/face%2F1/thumbnail')
})

test('people api validates payloads and keeps names out of URLs', async () => {
  const calls = []
  const payloads = [
    { items: [person()], total: 1, revision: 7 },
    { items: [face()], total: 1, revision: 8, person: null },
    { enabled: true, indexing: true, revision: 9, pending: 0, failed: 0, processed: 1, review: 2, lastSyncAt: null, calibrated: true, healthy: true, canUndo: true },
    { revision: 10 },
  ]
  const api = createPeopleApi(async (path, options) => {
    calls.push([path, options])
    return payloads.shift()
  })
  const { signal } = new AbortController()
  assert.deepEqual(await api.listPeople(false, 'andi', 0, signal), { items: [person()], total: 1, revision: 7 })
  assert.equal((await api.listFaces('review', null, 0, signal)).items[0].id, 'face-1')
  assert.equal((await api.getStatus(signal)).enabled, true)
  assert.deepEqual(await api.postAction(9, { type: 'undo' }), { revision: 10 })
  assert.deepEqual(calls.map(([url, options]) => [url, options?.method ?? 'GET', options?.body && JSON.parse(options.body)]), [
    ['/system/ai/people/people/search?hidden=0&offset=0&limit=40', 'POST', { q: 'andi' }],
    ['/system/ai/people/faces?view=review&offset=0&limit=40', 'GET', undefined],
    ['/system/ai/people/status', 'GET', undefined],
    ['/system/ai/people/actions', 'POST', { revision: 9, action: { type: 'undo' } }],
  ])
  assert.ok(calls.every(([, options]) => options?.signal === signal || options?.method === 'POST'))
  assert.equal(JSON.stringify(calls).includes('Bearer'), false)
})

test('people api rejects malformed lists instead of rendering fabricated people', async () => {
  const bad = createPeopleApi(async () => ({ items: [{ id: 'x' }], total: -1, revision: 0 }))
  await assert.rejects(bad.listPeople(false, '', 0), /Invalid people list/)
  const badFaces = createPeopleApi(async () => ({ items: [], total: 0, revision: 0, person: { id: 1 } }))
  await assert.rejects(badFaces.listFaces('review', null, 0), /Invalid face list/)
})

test('labels stay neutral and dates never invent a capture time', () => {
  assert.equal(personLabel(person({ name: ' Budi ' })), 'Budi')
  assert.equal(personLabel(person({ name: null })), 'Unnamed person')
  assert.equal(personLabel(person({ name: '  ' })), 'Unnamed person')
  assert.ok(faceDateLabel('2026-01-02T03:04:05.000Z'))
  assert.equal(faceDateLabel(''), null)
  assert.equal(faceDateLabel('not-a-date'), null)
})

test('timeline grouping keeps one entry per photo and preserves first-seen order', () => {
  const faces = [
    face({ id: 'a1', fileId: 'file-a' }),
    face({ id: 'b1', fileId: 'file-b' }),
    face({ id: 'a2', fileId: 'file-a', slot: 1 }),
    face({ id: 'c1', fileId: 'file-c' }),
    face({ id: 'b2', fileId: 'file-b', slot: 1 }),
  ]
  assert.deepEqual(uniqueFileIds(faces), ['file-a', 'file-b', 'file-c'])
  assert.deepEqual(groupFacesByFile(faces).map((group) => [group.fileId, group.faces.map((f) => f.id)]), [
    ['file-a', ['a1', 'a2']], ['file-b', ['b1', 'b2']], ['file-c', ['c1']],
  ])
  assert.deepEqual(uniqueFileIds([]), [])
})

test('face selection toggles immutably, prunes stale ids and keeps list order', () => {
  const faces = [face({ id: 'f1' }), face({ id: 'f2', fileId: 'file-2' }), face({ id: 'f3', fileId: 'file-3' })]
  const none = new Set()
  const one = toggleFaceSelection(none, 'f2')
  assert.deepEqual([...none], [])
  assert.deepEqual([...one], ['f2'])
  const two = toggleFaceSelection(one, 'f1')
  assert.deepEqual(selectedFaces(faces, two).map((f) => f.id), ['f1', 'f2'])
  assert.deepEqual([...pruneFaceSelection(two, faces.slice(0, 1))], ['f1'])
  assert.deepEqual([...toggleFaceSelection(two, 'f1')], ['f2'])
})

test('paging clamps back into range after corrections shrink a list', () => {
  assert.equal(clampOffset(0, 40), 0)
  assert.equal(clampOffset(41, 40), 40)
  assert.equal(clampOffset(40, 40), 0)
  assert.equal(clampOffset(1_000, 80), 80)
  assert.equal(clampOffset(-3, 80), 0)
})

test('stale writes are distinguishable from other failures', () => {
  assert.equal(isStaleError(Object.assign(new Error('conflict'), { status: 409 })), true)
  assert.equal(isStaleError(Object.assign(new Error('nope'), { status: 500 })), false)
  assert.equal(isStaleError(new Error('network')), false)
  assert.equal(errorStatus(Object.assign(new Error('gone'), { status: 404 })), 404)
  assert.equal(errorStatus(null), null)
})
