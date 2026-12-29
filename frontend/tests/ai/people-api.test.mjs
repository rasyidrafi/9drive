import assert from 'node:assert/strict'
import { test } from 'bun:test'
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
    load: (id) => id === `\0${entry}` ? `export * from '@/modules/ai/people/api'; export * from '@/modules/ai/people/people-format'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const {
  PEOPLE_PAGE_SIZE, clampOffset, createPeopleApi, errorStatus, faceDateLabel, faceThumbnailPath, facesPath,
  faceStateText, groupFacesByFile, isStaleError, peopleLiveSummary, peoplePath, personLabel, pruneFaceSelection, root, successText,
  selectedFaces, toggleFaceSelection, uniqueFileIds,
} = await import(`data:text/javascript;base64,${Buffer.from(output.find((item) => item.type === 'chunk').code).toString('base64')}`)

const person = (overrides = {}) => ({
  id: 'person-1', kind: 'cluster', identityId: null, profileIds: ['model-a'], clusterIds: [overrides.id ?? 'person-1'],
  name: 'Andi', hidden: false, coverId: 'face-cover', photoCount: 3, manualCover: false, provisional: false, ...overrides,
})
const face = (overrides = {}) => ({
  id: 'face-1', fileId: 'file-1', profileId: 'model-a', personId: null, confirmed: false, suggestion: null, alternative: null, skipped: false,
  date: '2026-01-02T03:04:05.000Z', slot: 0, ...overrides,
})
const status = (overrides = {}) => ({
  enabled: true, indexing: true, revision: 9, pending: 0, pendingIndex: 2, failed: 0, processed: 1,
  review: 2, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: true, undoConflict: null,
  history: [{ kind: 'auto-merge', createdAt: '2026-01-02T03:04:05.000Z' }], mergeQuestions: [], ...overrides,
})

test('people and face list paths keep hidden, search, view and paging explicit', () => {
  assert.equal(root, '/system/ai/people')
  assert.equal(PEOPLE_PAGE_SIZE, 40)
  assert.equal(peoplePath({ hidden: false, query: ' andi ', offset: 0 }), '/system/ai/people/people/search?hidden=0&offset=0&limit=40&mode=unified')
  assert.equal(peoplePath({ hidden: true, query: '', offset: 80, limit: 20 }), '/system/ai/people/people?hidden=1&offset=80&limit=20&mode=unified')
  assert.equal(peoplePath({ hidden: false, query: '', mode: 'byProfile', profileId: 'model-s', offset: 40, revision: 3 }),
    '/system/ai/people/people?hidden=0&offset=40&limit=40&revision=3&mode=byProfile&profileId=model-s')
  assert.equal(facesPath({ view: 'review', personId: null, offset: 0 }), '/system/ai/people/faces?view=review&offset=0&limit=40')
  assert.equal(facesPath({ view: 'unassigned', personId: null, offset: 40 }), '/system/ai/people/faces?view=unassigned&offset=40&limit=40')
  assert.equal(facesPath({ view: 'ignored', personId: null, profileId: 'model-a', offset: 0 }), '/system/ai/people/faces?view=ignored&offset=0&limit=40&profileId=model-a')
  assert.equal(facesPath({ view: 'person', personId: 'p/1', offset: 0 }), '/system/ai/people/faces?view=person&offset=0&limit=40&personId=p%2F1')
  assert.equal(facesPath({ view: 'identity', personId: 'p/1', offset: 40, revision: 3 }), '/system/ai/people/faces?view=identity&offset=40&limit=40&revision=3&personId=p%2F1')
  assert.throws(() => facesPath({ view: 'person', personId: null, offset: 0 }), /person is required/i)
  assert.equal(faceThumbnailPath({ id: 'face/1' }), '/system/ai/people/faces/face%2F1/thumbnail')
  assert.equal(faceThumbnailPath({ id: 'face/1', ignored: true }), '/system/ai/people/faces/face%2F1/thumbnail?ignored=1')
  assert.equal(faceThumbnailPath({ id: 'face-1', frameIndex: 2, ignored: true }), '/system/ai/people/faces/face-1/thumbnail?frame=2&ignored=1')
})

test('people api validates payloads and keeps names out of URLs', async () => {
  const calls = []
  const reviewFace = face({ suggestion: person(), alternative: person({ id: 'person-2', provisional: true }) })
  const payloads = [
    { items: [person()], total: 1, revision: 7 },
    { items: [reviewFace], total: 1, revision: 8, person: null },
    status(),
    { revision: 10 },
  ]
  const api = createPeopleApi({ fetchJson: async (path, options) => {
    calls.push([path, options])
    return payloads.shift()
  } })
  const { signal } = new AbortController()
  assert.deepEqual(await api.listPeople({ hidden: false, query: ' andi ', offset: 0, signal }), { items: [person()], total: 1, revision: 7 })
  assert.deepEqual((await api.listFaces({ view: 'review', personId: null, offset: 0, signal })).items, [reviewFace])
  assert.deepEqual(await api.getStatus({ signal }), status())
  assert.deepEqual(await api.postAction({ revision: 9, action: { type: 'rename', personId: 'person-1', name: 'Andi' } }), { revision: 10 })
  assert.deepEqual(calls.map(([url, options]) => [url, options?.method ?? 'GET', options?.body && JSON.parse(options.body)]), [
    ['/system/ai/people/people/search?hidden=0&offset=0&limit=40&mode=unified', 'POST', { q: 'andi' }],
    ['/system/ai/people/faces?view=review&offset=0&limit=40', 'GET', undefined],
    ['/system/ai/people/status', 'GET', undefined],
    ['/system/ai/people/actions', 'POST', { revision: 9, action: { type: 'rename', personId: 'person-1', name: 'Andi' } }],
  ])
  assert.ok(calls.slice(0, 3).every(([, options]) => options.signal === signal))
  assert.equal(JSON.stringify(calls).includes('Bearer'), false)
})

test('people api rejects malformed lists instead of rendering fabricated people', async () => {
  const bad = createPeopleApi({ fetchJson: async () => ({ items: [{ id: 'x' }], total: -1, revision: 0 }) })
  await assert.rejects(bad.listPeople({ hidden: false, query: '', offset: 0 }), /Invalid people list/)
  const badFaces = createPeopleApi({ fetchJson: async () => ({ items: [], total: 0, revision: 0, person: { id: 1 } }) })
  await assert.rejects(badFaces.listFaces({ view: 'review', personId: null, offset: 0 }), /Invalid face list/)
  const badAlternative = createPeopleApi({ fetchJson: async () => ({
    items: [face({ alternative: person({ provisional: undefined }) })], total: 1, revision: 0, person: null,
  }) })
  await assert.rejects(badAlternative.listFaces({ view: 'review', personId: null, offset: 0 }), /Invalid face list/)
})

test('face disposition actions keep their IDs and optional face fields are validated', async () => {
  const calls = []
  const actions = [
    { type: 'ignore', ids: ['face-1'] },
    { type: 'restore', ids: ['face-1'] },
    { type: 'unassign', ids: ['face-1'] },
    { type: 'resume', ids: ['face-1'] },
  ]
  const api = createPeopleApi({ fetchJson: async (path, options) => {
    calls.push([path, JSON.parse(options.body)])
    return { revision: 2 }
  } })
  for (const action of actions) await api.postAction({ revision: 1, action })
  assert.deepEqual(calls, actions.map(action => ['/system/ai/people/actions', { revision: 1, action }]))

  const valid = face({ ignored: true, frameCount: 1 })
  assert.deepEqual((await createPeopleApi({ fetchJson: async () => ({ items: [valid], total: 1, revision: 2, person: null }) })
    .listFaces({ view: 'ignored', personId: null, offset: 0 })).items, [valid])
  for (const invalidFace of [face({ ignored: 'yes' }), face({ frameCount: 0 }), face({ frameCount: -1 }), face({ frameCount: 1.5 })]) {
    await assert.rejects(createPeopleApi({ fetchJson: async () => ({ items: [invalidFace], total: 1, revision: 2, person: null }) })
      .listFaces({ view: 'ignored', personId: null, offset: 0 }), /Invalid face list/)
  }
})

test('album files are optional and validated when present', async () => {
  const file = { id: 'file-1', name: 'photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: 'v1',
    createdAt: '2026-01-02T03:04:05.000Z', capturedAt: null, galleryAt: '2026-01-02T03:04:05.000Z',
    thumbnailPositionX: 0.3, thumbnailPositionY: 0.7, compressed: false, starred: true, mediaWidth: 1200, mediaHeight: 800 }
  const options = { view: 'person', personId: 'person-1', offset: 0 }
  for (const files of [undefined, [], [file]]) {
    const response = { items: files?.length ? [face(), face({ id: 'face-2' })] : [], total: 0, revision: 1, person: person(), ...(files === undefined ? {} : { files }) }
    assert.deepEqual(await createPeopleApi({ fetchJson: async () => response }).listFaces(options), response)
  }
  for (const files of [null, [{}], [{ ...file, thumbnailVersion: null }], [{ ...file, mediaWidth: 'bad' }], [file, file], [{ ...file, id: 'other' }]]) {
    await assert.rejects(createPeopleApi({ fetchJson: async () => ({ items: [face()], total: 1, revision: 1, person: person(), files }) }).listFaces(options), /Invalid face list/)
  }
})

test('frame album option and response fields are validated', async () => {
  const options = { view: 'person', personId: 'person-1', offset: 0, frames: true }
  const response = { items: [face({ fileIndex: 3, timestampMs: 500 })], total: 7, frameTotal: 7, revision: 1, person: person() }
  let path
  const api = createPeopleApi({ fetchJson: async (url) => { path = url; return response } })
  assert.deepEqual(await api.listFaces(options), response)
  assert.match(path, /[?&]frames=1/)
  assert.doesNotMatch(facesPath({ ...options, frames: false }), /frames=/)
  assert.throws(() => facesPath({ ...options, frames: '1' }), /frames option/)
  assert.throws(() => facesPath({ ...options, view: 'review', personId: null }), /album/)
  for (const bad of [{ ...response, frameTotal: -1 }, { ...response, items: [face({ fileIndex: -1 })] },
    { ...response, items: [face({ timestampMs: NaN })] }]) {
    await assert.rejects(createPeopleApi({ fetchJson: async () => bad }).listFaces(options), /Invalid face list/)
  }
})

test('status requires distinct processing states and valid history, regardless of undo availability', async () => {
  const blocked = status({ canUndo: false, undoConflict: 'A newer correction conflicts.' })
  assert.deepEqual(await createPeopleApi({ fetchJson: async () => blocked }).getStatus(), blocked)
  for (const invalid of [
    status({ workerAvailable: undefined }), status({ pendingIndex: -1 }),
    status({ undoConflict: false }), status({ history: [{ kind: 'merge', createdAt: 'not-a-date' }] }),
  ]) await assert.rejects(createPeopleApi({ fetchJson: async () => invalid }).getStatus(), /Invalid people status/)
})

test('status requires canonical merge questions with two complete albums', async () => {
  const first = person()
  const second = person({ id: 'person-2', name: 'Budi' })
  const withQuestion = status({ mergeQuestions: [{ first, second }] })
  assert.deepEqual(await createPeopleApi({ fetchJson: async () => withQuestion }).getStatus(), withQuestion)
  for (const mergeQuestions of [undefined, null, [{ first }], [{ first, second: first }]]) {
    await assert.rejects(createPeopleApi({ fetchJson: async () => status({ mergeQuestions }) }).getStatus(), /Invalid people status/)
  }
})

test('named request options preserve uncached availability, paging and revision bodies', async () => {
  const calls = []
  const api = createPeopleApi({ fetchJson: async (path, options) => {
    calls.push([path, options])
    if (path.includes('/people?')) return { items: [], total: 0, revision: 1 }
    return { revision: 2 }
  } })
  const { signal } = new AbortController()
  await api.getAvailability({ signal })
  await api.listPeople({ hidden: true, query: '   ', offset: 20, limit: 10, signal })
  assert.deepEqual(await api.setPolicy({ enabled: false, revision: 1 }), { revision: 2 })
  assert.deepEqual(await api.reset({ revision: 1, scope: 'profile', profileId: 'model-s' }), { revision: 2 })
  assert.deepEqual(await api.retry({ revision: 1, scope: 'all' }), { revision: 2 })
  assert.deepEqual(calls, [
    ['/system/ai/people/availability', { signal, cache: 'no-store' }],
    ['/system/ai/people/people?hidden=1&offset=20&limit=10&mode=unified', { signal, cache: 'no-store' }],
    ['/system/ai/people/policy', { method: 'PUT', cache: 'no-store', body: '{"enabled":false,"revision":1}' }],
    ['/system/ai/people/reset', { method: 'POST', cache: 'no-store', body: '{"revision":1,"scope":"profile","profileId":"model-s"}' }],
    ['/system/ai/people/retry', { method: 'POST', cache: 'no-store', body: '{"revision":1,"scope":"all"}' }],
  ])
})

test('catalog keeps historical face profiles; link and unlink send IDs rather than names', async () => {
  const calls = []
  const archived = { id: 'model-a', task: 'face.analysis', modelId: 'face-a', modelRevision: '1', label: 'Face A',
    dimension: 512, peoplePolicy: 'a-v1', video: true, approved: false, disposition: 'archived', results: 3, clusters: 1 }
  const api = createPeopleApi({ fetchJson: async (path, options) => {
    calls.push([path, options])
    return path.endsWith('/profiles') ? { profiles: [archived, { ...archived, id: 'embedding', task: 'image.embedding' }] } : { revision: 2 }
  } })
  assert.deepEqual(await api.listProfiles(), [archived])
  const actions = [{ type: 'link', clusterId: 'local', identityId: 'person' }, { type: 'unlink', clusterId: 'local', revealHidden: true }]
  for (const action of actions) await api.postAction({ revision: 1, action })
  assert.equal(calls[0][0], '/system/ai/profiles')
  assert.deepEqual(calls.slice(1).map(([, options]) => JSON.parse(options.body)), actions.map(action => ({ revision: 1, action })))
})

test('labels stay neutral and dates never invent a capture time', () => {
  assert.equal(personLabel(person({ name: ' Budi ' })), 'Budi')
  assert.equal(personLabel(person({ name: null })), 'Unnamed person')
  assert.equal(personLabel(person({ name: '  ' })), 'Unnamed person')
  assert.ok(faceDateLabel('2026-01-02T03:04:05.000Z'))
  assert.equal(faceDateLabel(''), null)
  assert.equal(faceDateLabel('not-a-date'), null)
})

test('ignored state and disposition feedback use explicit labels', () => {
  assert.equal(faceStateText(face({ ignored: true, skipped: true, personId: 'person-1' })), 'Ignored face')
  assert.equal(successText({ type: 'ignore', ids: ['face-1'] }), 'Faces ignored.')
  assert.equal(successText({ type: 'restore', ids: ['face-1'] }), 'Faces restored to Unassigned.')
  assert.equal(successText({ type: 'unassign', ids: ['face-1'] }), 'Faces returned to Unassigned.')
  assert.equal(successText({ type: 'resume', ids: ['face-1'] }), 'Matching resumed for those faces.')
  assert.equal(peopleLiveSummary({ view: 'ignored', total: 0, hidden: false, query: '', status: null, facesTotal: 2 }), '2 ignored faces')
})

test('timeline grouping keeps one entry per photo and preserves first-seen order', () => {
  const faces = [
    face({ id: 'a1', fileId: 'file-a' }),
    face({ id: 'b1', fileId: 'file-b' }),
    face({ id: 'a2', fileId: 'file-a', profileId: 'model-s' }),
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
  assert.equal(clampOffset({ total: 0, offset: 40 }), 0)
  assert.equal(clampOffset({ total: 41, offset: 40 }), 40)
  assert.equal(clampOffset({ total: 40, offset: 40 }), 0)
  assert.equal(clampOffset({ total: 1_000, offset: 80 }), 80)
  assert.equal(clampOffset({ total: -3, offset: 80 }), 0)
})

test('stale writes are distinguishable from other failures', () => {
  assert.equal(isStaleError(Object.assign(new Error('conflict'), { status: 409 })), true)
  assert.equal(isStaleError(Object.assign(new Error('nope'), { status: 500 })), false)
  assert.equal(isStaleError(new Error('network')), false)
  assert.equal(errorStatus(Object.assign(new Error('gone'), { status: 404 })), 404)
  assert.equal(errorStatus(null), null)
})


test('saved names use private POST search with revision and an ID-only delete', async () => {
  const calls = []
  const result = { items: [{ id: 'detached-id', name: 'Ada', hidden: false }], total: 1, revision: 3 }
  const api = createPeopleApi({ fetchJson: async (path, options) => {
    calls.push([path, options.method, options.cache, JSON.parse(options.body)])
    return path.endsWith('/search') ? result : { revision: 4 }
  } })
  assert.deepEqual(await api.searchDetached({ query: ' Ada ', offset: 40, limit: 40, revision: 3 }), result)
  assert.deepEqual(await api.deleteDetached({ identityId: 'detached-id', revision: 3 }), { revision: 4 })
  assert.deepEqual(calls, [
    ['/system/ai/people/detached/search', 'POST', 'no-store', { q: 'Ada', offset: 40, limit: 40, revision: 3 }],
    ['/system/ai/people/detached/delete', 'POST', 'no-store', { identityId: 'detached-id', revision: 3 }],
  ])
})


test('link impact is an uncached, abortable POST keyed by revision and IDs only', async () => {
  const calls = []
  const result = { revision: 5, sourceFiles: 2, targetFiles: 3, overlap: 1, uniqueFiles: 4, conflict: false }
  const api = createPeopleApi({ fetchJson: async (path, options) => { calls.push([path, options]); return result } })
  const { signal } = new AbortController()
  const selection = { revision: 5, clusterId: 'local', identityId: 'saved' }
  assert.deepEqual(await api.previewLink({ ...selection, signal }), result)
  assert.deepEqual(calls, [['/system/ai/people/link-preview', { method: 'POST', signal, cache: 'no-store', body: JSON.stringify(selection) }]])
})
