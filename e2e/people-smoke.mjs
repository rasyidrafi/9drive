import assert from 'node:assert/strict'
import { faceGrant, faceResult } from './face-fixture.mjs'

const vector = (...entries) => Array.from({ length: 12 }, (_, i) => entries.find(([axis]) => axis === i)?.[1] ?? 0)
const basis = axis => vector([axis, 1])
const ordinary = (axis, slot) => vector([axis, 1], [slot + 2, 0.3])
const hasFiles = (faces, files) => faces.length === files.length && files.every(file => faces.some(face => face.fileId === file.id))

// Synthetic geometry is chosen for deterministic decisions, not to validate recognition accuracy.
// All requests target the disposable Compose network; never print response bodies or identifiers.
export async function peopleSmoke({ A, B, call, until, makeWorker, runJob, upload, jobOf, deleteResult, putPolicy, pollSearch }) {
  let profileId
  const pp = (path, data, expected, method, token = A) =>
    call(`/system/ai/people${path}`, token, data, expected, undefined, method)
  const status = () => pp('/status')
  const policy = async (enabled, expected) => pp('/policy', { enabled, revision: (await status()).revision }, expected, 'PUT')
  const action = value => until(async () => pp('/actions', { action: value, revision: (await status()).revision }, [200, 409]), `People ${value.type}`)
  const faces = async (view, id) => (await pp(`/faces?view=${view}${id ? `&personId=${id}` : ''}`)).items
  const albums = async (hidden = false) => (await pp(`/people?mode=byProfile&profileId=${profileId}&hidden=${Number(hidden)}`)).items
  const allAlbums = async () => [...await albums(), ...await albums(true)]
  const history = async () => (await status()).history
  const observation = (file, view) => until(async () => (await faces(view)).find(face => face.fileId === file.id), `${view} fixture`)
  const fileFaces = async file => {
    const { tasks } = await call(`/system/ai/files/${file.id}/results`, A)
    const task = tasks.find(row => row.task === 'face.analysis')
    return (task?.jobs ?? []).flatMap(job => job.output?.detections ?? [])
      .flatMap(track => track.frames ?? []).flatMap(frame => frame.person ? [{ ...frame.person, frameIndex: frame.frameIndex }] : [])
  }
  const settled = label => until(async () => {
    const value = await status()
    return value.healthy && !value.pending && !value.failed && value
  }, label)
  const albumFor = (files, provisional = false) => until(async () => {
    for (const album of await allAlbums()) {
      if (Boolean(album.provisional) === provisional && album.photoCount === files.length && hasFiles(await faces('person', album.id), files)) return album
    }
  }, provisional ? 'provisional pair' : 'established album')
  const thumbnail = (face, token = A, ignored = false) => fetch(`http://frontend/api/system/ai/people/faces/${face.id}/thumbnail${ignored ? '?ignored=1' : ''}`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
  })

  const initial = await status()
  assert.ok(!initial.enabled && !initial.indexing, 'People and indexing must default off')
  await policy(true, 403)
  const config = { name: 'Synthetic faces', maxConcurrency: 1, grants: [faceGrant] }
  await call('/system/ai/workers', A, config, 400)
  await call('/system/ai/workers', A, {
    ...config, faceConsent: true, grants: [{ ...faceGrant, modelRevision: 'invalid-fixture' }],
  }, 400)
  const worker = await makeWorker(A, faceGrant.task, faceGrant.modelRevision)
  profileId = worker.profile.id
  let next = 0
  async function fixture(components, weaker = false) {
    const name = `people-${++next}.png`
    const id = await upload(A, name, next)
    const result = faceResult([components])
    if (weaker) result.faces[0].quality = Object.fromEntries(Object.keys(result.faces[0].quality).map(key => [key, 0.5]))
    if (next === 1) await call('/system/ai/jobs', A, { fileIds: [id], workerId: worker.workerId, grant: faceGrant }, 400)
    const resultId = await runJob(A, worker, name, result)
    const { jobId } = await jobOf(A, name, faceGrant.task, worker.revision)
    return { id, jobId, resultId }
  }

  const first = await fixture(ordinary(0, 0))
  await call('/system/ai/vector/search', A, { resultId: first.resultId, slot: 0, limit: 5 }, 404)
  await putPolicy(A, false, true)
  await policy(true)
  await observation(first, 'unassigned')
  const second = await fixture(ordinary(0, 1))
  await observation(second, 'unassigned')
  await settled('ordinary pair reevaluation')
  assert.equal((await allAlbums()).length, 0, 'ordinary evidence must not form a pair')
  const third = await fixture(ordinary(0, 2))
  const left = await albumFor([first, second, third])
  assert.ok((await faces('person', left.id)).every(face => !face.confirmed), 'automatic core is not a confirmation')

  const pair = [await fixture(basis(9)), await fixture(basis(9))]
  const pending = await albumFor(pair, true)
  const established = await albumFor([...pair, await fixture(basis(9))])
  assert.ok(pending.id === established.id, 'third independent source promotes the same album')

  const rightFiles = [await fixture(ordinary(1, 0)), await fixture(ordinary(1, 1)), await fixture(ordinary(1, 2))]
  const right = await albumFor(rightFiles)
  const ambiguous = await fixture(vector([0, 1], [1, 1]))
  const candidate = await observation(ambiguous, 'review')
  const reviewThumbnail = await thumbnail(candidate)
  assert.equal(reviewThumbnail.status, 200, 'first Review visit')
  assert.match(reviewThumbnail.headers.get('content-type') ?? '', /^image\/webp/)
  const reviewBytes = Buffer.from(await reviewThumbnail.arrayBuffer())
  assert.ok(reviewBytes.length > 0 && reviewBytes.length <= 262_144)
  const proposed = candidate.suggestion?.id
  assert.ok(proposed === left.id || proposed === right.id, 'review must propose a plausible person')
  const destination = proposed === left.id ? right.id : left.id
  assert.ok(candidate.alternative?.id === destination, 'review must identify the competing album')
  await action({ type: 'reject', ids: [candidate.id], personId: proposed })
  await action({ type: 'move', ids: [candidate.id], personId: destination })
  assert.ok((await faces('person', destination)).some(face => face.id === candidate.id && face.confirmed))
  assert.ok(!(await faces('review')).some(face => face.id === candidate.id), 'corrected observation left Review')
  assert.ok((await history()).some(entry => entry.kind === 'move'), 'manual correction appears in history')

  // Weak observations do not seed a core. Create duplicate albums explicitly so the test
  // exercises merging two existing albums, not merely automatic placement into the first.
  const group = async (axis = 10, name) => {
    const files = [await fixture(basis(axis), true), await fixture(basis(axis), true)]
    const members = await Promise.all(files.map(file => observation(file, 'unassigned')))
    await action({ type: 'create', ids: members.map(member => member.id), name })
    return { files, members }
  }
  const source = await group()
  await albumFor(source.files)
  const duplicate = await group()
  const merged = await albumFor([...source.files, ...duplicate.files])
  await until(async () => (await history()).some(entry => entry.kind === 'auto-merge'), 'automatic merge history')
  assert.ok((await status()).canUndo, 'automatic merge must be undoable')
  await action({ type: 'undo' })
  await albumFor(source.files)
  await albumFor(duplicate.files)
  await settled('undo reevaluation')
  assert.ok(!(await allAlbums()).some(album => album.id === merged.id && album.photoCount === 4), 'undo must prevent immediate re-merging')

  const named = await group(11, 'North')
  const distinct = await group(11, 'South')
  const question = await until(async () => (await status()).mergeQuestions[0], 'conflicting names question')
  assert.deepEqual(new Set([question.first.name, question.second.name]), new Set(['North', 'South']))
  await action({ type: 'separate', personId: question.first.id, sourceId: question.second.id })
  await settled('named album separation')
  assert.equal((await status()).mergeQuestions.length, 0)
  await albumFor(named.files)
  await albumFor(distinct.files)

  const good = await thumbnail(candidate)
  assert.equal(good.status, 200, 'eligible face thumbnail')
  assert.match(good.headers.get('content-type') ?? '', /^image\/webp/)
  assert.ok(reviewBytes.equals(Buffer.from(await good.arrayBuffer())), 'album reuses the Review observation after correction')
  assert.equal((await thumbnail(candidate, B)).status, 404, 'foreign face thumbnail')
  await putPolicy(A, false, false)
  await pp('/people', undefined, 403)
  assert.equal((await thumbnail(candidate)).status, 404, 'index consent withdrawal disables thumbnail access')
  await putPolicy(A, false, true)
  await until(async () => (await faces('person', destination)).some(face => face.id === candidate.id && face.confirmed), 'correction after consent restored')

  await pollSearch(A, first.resultId, 0, rows => rows.some(row => row.fileId === ambiguous.id), 'corrected face indexed')
  await deleteResult(A, ambiguous.jobId)
  await pollSearch(A, first.resultId, 0, rows => !rows.some(row => row.fileId === ambiguous.id), 'deleted face no longer searchable')
  assert.ok(!(await faces('person', destination)).some(face => face.id === candidate.id), 'deleted result left the album')
  assert.equal((await thumbnail(candidate)).status, 404, 'deleted result thumbnail inaccessible')
  assert.ok((await call('/files?q=people-', A)).files.some(file => file.id === ambiguous.id), 'result deletion preserves original')

  const removed = duplicate.files[0]
  for (const path of ['/files/batch', '/files/batch/permanent']) {
    assert.equal((await call(path, A, { fileIds: [removed.id] }, 200, undefined, 'DELETE')).deleted, 1)
  }
  assert.equal((await thumbnail(duplicate.members[0])).status, 404, 'permanent deletion removes thumbnail access')

  const imageWorker = await makeWorker(A, 'image.embedding', 'v1')
  const firstImage = await runJob(A, imageWorker, 'people-1.png', { vector: [1, 0, 0] })
  await runJob(A, imageWorker, 'people-2.png', { vector: [0.8, 0.6, 0] })
  await putPolicy(A, true, true)
  await pollSearch(A, firstImage, 0, rows => rows.length === 1 && rows[0].fileId === second.id, 'unchanged image embedding')
  await pp('/reset', { revision: (await status()).revision }, 400)
  await pp('/reset', { scope: 'all', revision: (await status()).revision })
  const cleared = await status()
  assert.ok(!cleared.enabled && !cleared.canUndo && !cleared.pending && !cleared.processed && !cleared.history.length)
  await pollSearch(A, firstImage, 0, rows => rows.some(row => row.fileId === second.id), 'People reset preserves image embeddings')

  // Leave one isolated disposable observation for people-browser.mjs. It stays out of the
  // named fixture albums and lets both stages exercise the real per-frame disposition UI.
  await policy(true)
  const ignoreFixtureName = 'people-ignore-roundtrip.png'
  const ignoreFixture = { id: await upload(A, ignoreFixtureName, 71) }
  ignoreFixture.resultId = await runJob(A, worker, ignoreFixtureName, faceResult([basis(7)]))
  const ignoreFace = await observation(ignoreFixture, 'unassigned')
  await action({ type: 'create', ids: [ignoreFace.id], name: 'Ignore regression face' })
  const ignoreAlbum = await albumFor([ignoreFixture])
  assert.ok((await faces('person', ignoreAlbum.id)).some(face => face.id === ignoreFace.id && face.confirmed),
    'fixture begins assigned so Restore must not reinstate the old person')
  const initiallyAssigned = await until(async () => (await fileFaces(ignoreFixture)).find(face => face.id === ignoreFace.id),
    'assigned file details face')
  assert.equal(initiallyAssigned.personId, ignoreAlbum.id)
  assert.equal((await thumbnail(initiallyAssigned)).status, 200, 'assigned frame thumbnail')

  const ignoreWrite = await until(async () => {
    const revision = (await status()).revision
    const saved = await pp('/actions', { revision, action: { type: 'ignore', ids: [ignoreFace.id] } }, [200, 409])
    if (!saved) return false
    assert.equal(saved.revision, revision + 1, 'bulk Ignore advances People revision once')
    return { revision, saved }
  }, 'bulk Ignore action')
  const ignoredFace = await until(async () => {
    const row = (await fileFaces(ignoreFixture)).find(face => face.id === ignoreFace.id)
    return row?.ignored && row.personId === null && row.name === null && row.revision === ignoreWrite.saved.revision ? row : false
  }, 'ignored file details face')
  const ignoredPage = await pp(`/faces?view=ignored&profileId=${profileId}&limit=100`)
  assert.ok(ignoredPage.items.some(face => face.id === ignoreFace.id && face.ignored), 'ignored face is present in the dedicated API list')
  const unassignedAfterIgnore = await pp(`/faces?view=unassigned&profileId=${profileId}&limit=100`)
  assert.ok(!unassignedAfterIgnore.items.some(face => face.id === ignoreFace.id), 'ignored face leaves Unassigned')
  assert.equal((await thumbnail(ignoredFace)).status, 404, 'normal thumbnail access rejects an ignored face')
  const ignoredThumbnail = await thumbnail(ignoredFace, A, true)
  assert.equal(ignoredThumbnail.status, 200, 'ignored-list thumbnail access')
  assert.match(ignoredThumbnail.headers.get('content-type') ?? '', /^image\/webp/)

  await pp('/actions', { revision: ignoreWrite.revision, action: { type: 'restore', ids: [ignoreFace.id] } }, 409)
  const stillIgnored = (await fileFaces(ignoreFixture)).find(face => face.id === ignoreFace.id)
  assert.ok(stillIgnored?.ignored, 'stale Restore leaves the face ignored')

  const restoreWrite = await until(async () => {
    const revision = (await status()).revision
    const saved = await pp('/actions', { revision, action: { type: 'restore', ids: [ignoreFace.id] } }, [200, 409])
    if (!saved) return false
    assert.equal(saved.revision, revision + 1, 'bulk Restore advances People revision once')
    return saved
  }, 'bulk Restore action')
  assert.ok(restoreWrite.revision > ignoreWrite.saved.revision)
  const restoredFace = await until(async () => {
    const row = (await fileFaces(ignoreFixture)).find(face => face.id === ignoreFace.id)
    return row && !row.ignored && row.personId === null && row.name === null ? row : false
  }, 'restored file details face')
  const unassignedAfterRestore = await pp(`/faces?view=unassigned&profileId=${profileId}&limit=100`)
  assert.ok(unassignedAfterRestore.items.some(face => face.id === ignoreFace.id), 'Restore returns the face to Unassigned')
  const ignoredAfterRestore = await pp(`/faces?view=ignored&profileId=${profileId}&limit=100`)
  assert.ok(!ignoredAfterRestore.items.some(face => face.id === ignoreFace.id), 'Restore removes the face from the Ignored list')
  assert.equal(restoredFace.personId, null, 'Restore does not reinstate its old person')
  assert.equal((await thumbnail(restoredFace)).status, 200, 'restored frame thumbnail')
  assert.equal((await thumbnail(restoredFace, A, true)).status, 404, 'ignored thumbnail scope closes after Restore')

  // The browser stage begins assigned so it can verify detachment in File details.
  await action({ type: 'create', ids: [ignoreFace.id], name: 'Ignore regression face' })
  const browserFixtureFace = await until(async () => (await fileFaces(ignoreFixture)).find(face =>
    face.id === ignoreFace.id && face.personId !== null && face.name === 'Ignore regression face'), 'assigned browser regression face')
  assert.ok(browserFixtureFace.personId, 'browser fixture starts assigned')

  await call(`/system/ai/workers/${worker.workerId}`, A, { status: 'revoked' }, 200, undefined, 'PATCH')
  console.log('OK: People consent, discovery, review, correction, Ignore/Restore, automatic merge and undo, deletion, and image embedding')
}
