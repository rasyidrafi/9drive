import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Synthetic Phase 4 E2E (HTTP only). Runs inside the browser container after
// the matching vector-smoke.mjs stage on the same stack:
//   setup   -> after vector setup   (Qdrant up, face results indexed)
//   offline -> after vector offline (Qdrant stopped, MySQL authoritative)
//   rebuilt -> after vector rebuilt (Qdrant emptied and rebuilt from MySQL)
// This file only reuses the owners/files/jobs created by vector-smoke.mjs and
// never modifies vector fixtures, files, jobs or vector policies. Cross-stage
// state is deterministic People names plus vector-*.png filenames only; all
// IDs are re-resolved through owner-scoped APIs in every stage. Automatic
// grouping may be absent (uncalibrated space), so faces are always collected
// across People (visible and hidden) and the unassigned/review views.
// Never log tokens, user IDs, person/face IDs, vectors or response bodies.
const origin = 'http://frontend/api'
const stage = process.argv[2]
assert.ok(['setup', 'offline', 'rebuilt'].includes(stage), 'usage: node people-smoke.mjs <setup|offline|rebuilt>')
const password = process.env.FIXTURE_PASSWORD
assert.ok(password, 'FIXTURE_PASSWORD is required')
const WRITE_TIMEOUT = 20_000

async function call(path, token, data, expected = 200, method) {
  const response = await fetch(`${origin}${path}`, {
    method: method ?? (data === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data && JSON.stringify(data),
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  assert.ok([expected].flat().includes(response.status), `${path.split('/').at(-1)}: unexpected HTTP ${response.status}`)
  if (path.startsWith('/system/ai')) assert.match(response.headers.get('cache-control') || '', /no-store/)
  if (response.status >= 400 || response.status === 204) return undefined
  return response.json()
}

async function raw(path, data, expected) {
  const response = await fetch(`${origin}${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data),
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  assert.ok([expected].flat().includes(response.status), `${path.split('/').at(-1)}: unexpected HTTP ${response.status}`)
  return response.status === 204 ? null : response.json().catch(() => null)
}

async function probe(path, token, data, method) {
  const response = await fetch(`${origin}${path}`, {
    method: method ?? (data === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data && JSON.stringify(data),
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

async function probeBinary(path, token) {
  const response = await fetch(`${origin}${path}`, {
    method: 'GET',
    headers: { ...(token && { Authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  const bytes = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)))
  return { status: response.status, headers: response.headers, bytes }
}

async function login(email) {
  const body = await raw('/auth/login', { email, password }, [200, 401])
  return body?.accessToken ? body : null
}

// Same fixture owners as vector-smoke.mjs: the primary owner created by
// smoke.mjs and the second owner promoted to admin by the parent run.sh.
// VECTOR_SECOND_EMAIL mirrors vector-smoke.mjs when the parent promotes and
// selects a different fixture account.
async function secondSession() {
  const email = process.env.VECTOR_SECOND_EMAIL || 'vector-second@example.invalid'
  let session = await login(email)
  if (!session) {
    await raw('/auth/register', { email, name: 'Vector second', password }, [201, 409])
    session = await login(email)
  }
  assert.ok(session?.accessToken, 'second fixture owner could not authenticate')
  return session
}

async function fileByName(token, fileName) {
  const { files } = await call(`/files?q=${encodeURIComponent(fileName)}`, token)
  const matches = (files || []).filter(file => file.name === fileName)
  assert.equal(matches.length, 1, `expected one active fixture file named ${fileName}`)
  return matches[0].id
}

// --- People API -------------------------------------------------------------
const pp = (path, ...args) => call(`/system/ai/people${path}`, ...args)

function assertNoVector(body, label) {
  assert.ok(!JSON.stringify(body ?? '').includes('"vector"'), `${label} exposed vector data`)
}

function assertRevision(body) {
  assert.ok(Number.isInteger(body?.revision) && body.revision >= 0, 'mutation response has no numeric revision')
}

function validatePerson(person, label = 'person') {
  assert.ok(typeof person?.id === 'string' && person.id.length > 0, `${label}.id must be a non-empty string`)
  assert.ok(person.name === null || typeof person.name === 'string', `${label}.name must be a string or null`)
  assert.equal(typeof person.hidden, 'boolean', `${label}.hidden must be a boolean`)
  assert.ok(person.coverId === null || typeof person.coverId === 'string', `${label}.coverId must be a string or null`)
  assert.ok(Number.isInteger(person.photoCount) && person.photoCount >= 0, `${label}.photoCount must be a non-negative integer`)
  assert.equal(typeof person.manualCover, 'boolean', `${label}.manualCover must be a boolean`)
}

function validateFace(face) {
  assert.ok(typeof face?.id === 'string' && face.id.length > 0, 'face.id must be a non-empty string')
  assert.ok(typeof face.fileId === 'string' && face.fileId.length > 0, 'face.fileId must be a non-empty string')
  assert.ok(face.personId === null || typeof face.personId === 'string', 'face.personId must be a string or null')
  assert.equal(typeof face.confirmed, 'boolean', 'face.confirmed must be a boolean')
  assert.ok(face.suggestion === null || typeof face.suggestion === 'string'
    || (typeof face.suggestion === 'object' && typeof face.suggestion.id === 'string'),
    'face.suggestion must be a person, an id or null')
  assert.ok(typeof face.date === 'string' && face.date.length > 0, 'face.date must be a non-empty string')
  assert.ok(Number.isInteger(face.slot) && face.slot >= 0, 'face.slot must be a non-negative integer')
}

async function pStatus(token) {
  const body = await pp('/status', token)
  for (const field of ['enabled', 'indexing', 'calibrated', 'healthy', 'canUndo']) {
    assert.equal(typeof body?.[field], 'boolean', `status.${field} must be a boolean`)
  }
  for (const field of ['revision', 'pending', 'failed', 'processed', 'review']) {
    assert.ok(Number.isInteger(body?.[field]) && body[field] >= 0, `status.${field} must be a non-negative integer`)
  }
  assert.ok(body.lastSyncAt === null || typeof body.lastSyncAt === 'string', 'status.lastSyncAt must be a string or null')
  assertNoVector(body, 'people status')
  return body
}

async function pPolicy(token, enabled, revision, expected = 200) {
  const body = await pp('/policy', token, { enabled, revision }, expected, 'PUT')
  if (expected === 200) assertRevision(body)
  return body
}

async function pReset(token, revision, expected = 200) {
  const body = await pp('/reset', token, { revision }, expected)
  if (expected === 200) assertRevision(body)
  return body
}

async function pRetry(token, revision) {
  const body = await pp('/retry', token, { revision })
  assertRevision(body)
  return body
}

async function pAction(token, action, revisionOverride) {
  const revision = revisionOverride ?? (await pStatus(token)).revision
  const body = await pp('/actions', token, { revision, action })
  assertRevision(body)
  return body.revision
}

async function pPeople(token, { hidden = 0, q, offset = 0, limit = 40 } = {}) {
  const query = new URLSearchParams({ hidden: String(hidden), offset: String(offset), limit: String(limit) })
  const body = q ? await pp(`/people/search?${query}`, token, { q }) : await pp(`/people?${query}`, token)
  assert.ok(Array.isArray(body?.items), 'people response has no items array')
  assert.ok(Number.isInteger(body.total) && body.total >= 0, 'people response total must be a non-negative integer')
  assert.ok(Number.isInteger(body.revision) && body.revision >= 0, 'people response revision must be a non-negative integer')
  body.items.forEach(person => validatePerson(person))
  assertNoVector(body, 'people list')
  return body
}

async function pFaces(token, { view, personId, offset = 0, limit = 40 }) {
  const query = new URLSearchParams({ view, offset: String(offset), limit: String(limit) })
  if (personId !== undefined) query.set('personId', personId)
  const body = await pp(`/faces?${query}`, token)
  assert.ok(Array.isArray(body?.items), 'faces response has no items array')
  assert.ok(Number.isInteger(body.total) && body.total >= 0, 'faces response total must be a non-negative integer')
  assert.ok(Number.isInteger(body.revision) && body.revision >= 0, 'faces response revision must be a non-negative integer')
  assert.ok(body.person === null || typeof body.person === 'object', 'faces response person must be an object or null')
  body.items.forEach(validateFace)
  assertNoVector(body, 'faces list')
  if (view === 'person') {
    assert.ok(body.person && body.person.id === personId, 'person faces response must echo the requested person')
  }
  return body
}

// --- Collection helpers -----------------------------------------------------
// Automatic grouping may be absent, so every stage collects faces from the
// visible and hidden People lists plus the unassigned and review views and
// deduplicates them by face id. Never assert an exact auto-grouped layout.
async function collectPeople(token, hidden = 0, limit = 40) {
  const byId = new Map()
  let offset = 0
  let total = 0
  for (let page = 0; page < 100; page++) {
    const body = await pPeople(token, { hidden, offset, limit })
    total = body.total
    for (const person of body.items) byId.set(person.id, person)
    if (body.items.length === 0 || byId.size >= total) break
    offset += body.items.length
  }
  return { people: [...byId.values()], total }
}

async function collectFacesView(token, view, personId = null, limit = 40) {
  const byId = new Map()
  const seenFiles = new Set()
  let offset = 0
  let total = 0
  for (let page = 0; page < 100; page++) {
    const body = await pFaces(token, { view, ...(personId ? { personId } : {}), offset, limit })
    total = body.total
    for (const face of body.items) {
      byId.set(face.id, face)
      seenFiles.add(face.fileId)
    }
    if (body.items.length === 0) break
    if (view === 'person') {
      // Person view pages by unique files and reports that count as total.
      if (seenFiles.size >= total) break
      offset += Math.max(1, new Set(body.items.map(face => face.fileId)).size)
    } else {
      if (byId.size >= total) break
      offset += body.items.length
    }
  }
  return { faces: [...byId.values()], total }
}

async function collectAll(token) {
  const visible = await collectPeople(token, 0)
  const hidden = await collectPeople(token, 1)
  const peopleById = new Map()
  for (const person of [...visible.people, ...hidden.people]) peopleById.set(person.id, person)
  const facesById = new Map()
  const addFaces = faces => { for (const face of faces) facesById.set(face.id, face) }
  addFaces((await collectFacesView(token, 'unassigned')).faces)
  addFaces((await collectFacesView(token, 'review')).faces)
  for (const person of peopleById.values()) {
    addFaces((await collectFacesView(token, 'person', person.id)).faces)
  }
  return { people: [...peopleById.values()], faces: [...facesById.values()], peopleById, facesById }
}

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let lastError
  do {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(400)
  } while (Date.now() < deadline)
  assert.fail(`${label} did not settle${lastError ? `: ${lastError.message.slice(0, 120)}` : ''}`)
}

async function untilCollected(token, predicate, label, timeout = 30_000) {
  return until(async () => {
    const all = await collectAll(token)
    return predicate(all) ? all : null
  }, label, timeout)
}

const facesOf = (all, personId) => all.faces.filter(face => face.personId === personId)
const personByName = (all, name) => all.people.find(person => person.name === name)
const faceById = (all, id) => all.facesById.get(id)
const facesFor = (all, fileId, slot) => all.faces
  .filter(face => face.fileId === fileId && (slot === undefined || face.slot === slot))
  .sort((a, b) => a.id.localeCompare(b.id))
const pickFace = (all, fileId, slot) => facesFor(all, fileId, slot)[0]
const sameIds = (faces, ids) => {
  const actual = faces.map(face => face.id).sort()
  const expected = [...ids].sort()
  return actual.length === expected.length && actual.every((id, index) => id === expected[index])
}

async function normalizeUnassigned(token, ids) {
  let all = await collectAll(token)
  const assigned = ids.filter(id => faceById(all, id)?.personId)
  if (assigned.length) await pAction(token, { type: 'split', ids: assigned })
  all = await collectAll(token)
  for (const id of ids) assert.equal(faceById(all, id)?.personId ?? null, null, 'face could not be returned to unassigned')
  return all
}

async function assertThumbnail(token, faceId, label) {
  const { status, headers, bytes } = await probeBinary(`/system/ai/people/faces/${faceId}/thumbnail`, token)
  assert.equal(status, 200, `${label}: thumbnail HTTP ${status}`)
  assert.match(headers.get('content-type') || '', /image\/webp/, `${label}: thumbnail is not webp`)
  assert.match(headers.get('cache-control') || '', /no-store/, `${label}: thumbnail is not private`)
  assert.ok(bytes.length > 20 && bytes.readUInt32LE(4) + 8 === bytes.length, `${label}: incomplete thumbnail`)
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF', `${label}: thumbnail has no RIFF header`)
  assert.equal(bytes.subarray(8, 12).toString(), 'WEBP', `${label}: thumbnail has no WEBP header`)
}

async function assertDeniedThumbnail(token, faceId, label, allowed = [401, 403, 404]) {
  const { status } = await probeBinary(`/system/ai/people/faces/${faceId}/thumbnail`, token)
  assert.ok(allowed.includes(status), `${label}: foreign or unauthenticated thumbnail returned HTTP ${status}`)
}

// A denied read may be a 401/403/404, or a 200 that contains none of the
// foreign records. Anything that leaks the foreign person or faces fails.
async function assertDeniedPersonFaces(token, personId, forbiddenFaceIds, label) {
  const query = new URLSearchParams({ view: 'person', personId, offset: '0', limit: '40' })
  const { status, body } = await probe(`/system/ai/people/faces?${query}`, token)
  if (status === 200) {
    assert.notEqual(body?.person?.id, personId, `${label}: leaked foreign person`)
    assert.ok(!(body?.items || []).some(face => forbiddenFaceIds.has(face.id)), `${label}: leaked foreign faces`)
  } else {
    assert.ok([401, 403, 404].includes(status), `${label}: unexpected HTTP ${status}`)
  }
}

async function assertNoLeakInPeopleList(token, forbiddenPersonIds, label) {
  for (const hidden of [0, 1]) {
    const { status, body } = await probe(`/system/ai/people/people?hidden=${hidden}&offset=0&limit=40`, token)
    if (status === 200) {
      assert.ok(!(body?.items || []).some(person => forbiddenPersonIds.has(person.id)), `${label}: leaked foreign person`)
    } else {
      assert.ok([401, 403, 404].includes(status), `${label}: unexpected HTTP ${status}`)
    }
  }
}

async function assertNoLeakInUnassigned(token, forbiddenFileIds, label) {
  const { status, body } = await probe('/system/ai/people/faces?view=unassigned&offset=0&limit=40', token)
  if (status === 200) {
    assert.ok(!(body?.items || []).some(face => forbiddenFileIds.has(face.fileId)), `${label}: leaked foreign faces`)
  } else {
    assert.ok([401, 403, 404].includes(status), `${label}: unexpected HTTP ${status}`)
  }
}

// --- Fixture owners (existing vector-smoke.mjs owners) -----------------------
const ownerSession = await login('owner@example.invalid')
assert.ok(ownerSession, 'primary fixture owner could not authenticate')
const A = ownerSession.accessToken
const B = (await secondSession()).accessToken

const MAIN = 'People Main'
const SECONDARY = 'People Secondary'
const SECONDARY_OFFLINE = 'People Secondary Offline'

// --- setup -------------------------------------------------------------------
async function stageSetup() {
  const files = {
    a1: await fileByName(A, 'vector-a1.png'),
    a2: await fileByName(A, 'vector-a2.png'),
    a3: await fileByName(A, 'vector-a3.png'),
    del: await fileByName(A, 'vector-del.png'),
  }
  const filesB = {
    b1: await fileByName(B, 'vector-b1.png'),
    b2: await fileByName(B, 'vector-b2.png'),
  }

  // People grouping is opt-in and separate from inference and indexing consent.
  assert.equal((await pStatus(A)).enabled, false, 'people grouping must default to off for the primary owner')
  assert.equal((await pStatus(B)).enabled, false, 'people grouping must default to off for the second owner')
  console.log('OK: people grouping defaults to off for both fixture owners')

  await pPolicy(A, true, (await pStatus(A)).revision)
  const enabledA = await pStatus(A)
  assert.equal(enabledA.enabled, true, 'people grouping did not enable for the primary owner')
  assert.equal(enabledA.indexing, true, 'status.indexing must reflect the enabled face indexing policy')
  console.log('OK: primary owner enabled people grouping over the indexed faces')

  // Existing indexed faces become grouping observations. Whether automatic
  // grouping placed some of them in unnamed People or left every face
  // unassigned is accepted either way.
  let all = await untilCollected(A,
    collected => facesFor(collected, files.a1).length >= 1 && facesFor(collected, files.a2).length >= 1,
    'primary owner faces after enabling people', 60_000)
  assert.equal(facesFor(all, files.a3).length, 0, 'a result without faces created a face observation')
  assert.equal(facesFor(all, files.del).length, 0, 'a deleted face result remained a grouping observation')
  console.log('OK: existing indexed faces were collected across people and unassigned faces')

  // Review skip: a real candidate disappears from review; with no candidates
  // a skip on an unassigned face must never become an identity decision.
  const review = await collectFacesView(A, 'review')
  if (review.faces.length > 0) {
    const target = review.faces[0]
    await pAction(A, { type: 'skip', ids: [target.id] })
    const after = await collectFacesView(A, 'review')
    assert.ok(!after.faces.some(face => face.id === target.id), 'skipped review candidate was offered again immediately')
    console.log('OK: skipping a review candidate removes it from review without deciding identity')
  } else if (facesFor(all, files.a2).length > 0) {
    const target = pickFace(all, files.a2, 0)
    const { status } = await probe('/system/ai/people/actions', A,
      { revision: (await pStatus(A)).revision, action: { type: 'skip', ids: [target.id] } })
    assert.ok([200, 400, 404, 409].includes(status), `skip without review candidates: unexpected HTTP ${status}`)
    if (status === 200) {
      const now = await collectAll(A)
      assert.equal(faceById(now, target.id)?.personId ?? null, null, 'skip assigned the face to a person')
    }
    console.log('OK: with no review candidates, skip made no identity decision')
  }

  // Deterministic manual choreography on the a1/a2 faces. The a1 file holds
  // two faces in the primary revision space; a second slot-0 observation may
  // exist from another revision space and is treated as an optional spare.
  const F1 = pickFace(all, files.a1, 0)
  const F2 = pickFace(all, files.a1, 1)
  const F3 = pickFace(all, files.a2, 0)
  assert.ok(F1 && F2 && F3, 'expected indexed faces on vector-a1.png and vector-a2.png')
  const spare = facesFor(all, files.a1, 0).find(face => face.id !== F1.id)
  all = await normalizeUnassigned(A, [F1.id, F2.id, F3.id])

  // Bulk create: two faces from one photo are one Person with one unique photo.
  await pAction(A, { type: 'create', ids: [F1.id, F2.id], name: 'People Alpha' })
  all = await untilCollected(A, collected => {
    const alpha = personByName(collected, 'People Alpha')
    return alpha && sameIds(facesOf(collected, alpha.id), [F1.id, F2.id])
  }, 'bulk-created person membership')
  const alpha = personByName(all, 'People Alpha')
  assert.equal(faceById(all, F1.id).confirmed, true, 'bulk create did not confirm the first face')
  assert.equal(faceById(all, F2.id).confirmed, true, 'bulk create did not confirm the second face')
  assert.equal(alpha.photoCount, 1, 'two faces from one photo must count as one unique photo')
  const alphaView = await collectFacesView(A, 'person', alpha.id)
  assert.equal(alphaView.total, 1, 'person view total must count unique files')
  assert.ok(sameIds(alphaView.faces, [F1.id, F2.id]), 'person view must return every face of its files')
  console.log('OK: bulk create confirms selected faces and counts unique photos once')

  // Rename keeps the stable person id and does not disturb membership.
  await pAction(A, { type: 'rename', personId: alpha.id, name: 'People Alpha Renamed' })
  all = await collectAll(A)
  const renamed = all.peopleById.get(alpha.id)
  assert.ok(renamed && renamed.name === 'People Alpha Renamed', 'rename did not keep the same person')
  assert.ok(sameIds(facesOf(all, alpha.id), [F1.id, F2.id]), 'rename changed person membership')

  // Manual cover can be set and returned to automatic.
  await pAction(A, { type: 'cover', personId: alpha.id, faceId: F2.id })
  let current = (await collectAll(A)).peopleById.get(alpha.id)
  assert.equal(current.manualCover, true, 'manual cover was not recorded')
  assert.equal(current.coverId, F2.id, 'manual cover does not point at the chosen face')
  await pAction(A, { type: 'cover', personId: alpha.id, faceId: null })
  current = (await collectAll(A)).peopleById.get(alpha.id)
  assert.equal(current.manualCover, false, 'cover did not return to automatic')
  console.log('OK: rename keeps identity and membership; manual cover can be set and reset to automatic')

  // Feedback on one face: confirm, reject, then explicitly confirm again.
  await pAction(A, { type: 'confirm', ids: [F3.id], personId: alpha.id })
  all = await collectAll(A)
  assert.equal(faceById(all, F3.id)?.personId, alpha.id, 'confirm did not place the face')
  assert.equal(faceById(all, F3.id).confirmed, true, 'confirm did not mark the face confirmed')
  assert.equal(all.peopleById.get(alpha.id).photoCount, 2, 'confirm did not update the unique photo count')

  await pAction(A, { type: 'reject', ids: [F3.id], personId: alpha.id })
  all = await collectAll(A)
  assert.equal(faceById(all, F3.id)?.personId ?? null, null, 'reject did not remove the face from the person')
  assert.ok(!facesOf(all, alpha.id).some(face => face.id === F3.id), 'rejected face stayed in the person')

  await pAction(A, { type: 'confirm', ids: [F3.id], personId: alpha.id })
  all = await collectAll(A)
  assert.equal(faceById(all, F3.id)?.personId, alpha.id, 're-confirming a rejected face did not revise the decision')
  assert.equal(faceById(all, F3.id).confirmed, true, 're-confirmed face is not confirmed')
  console.log('OK: confirm, reject and re-confirm revise one face without moving faces from its photo')

  // Creating a person from an assigned face moves only that face and records
  // the rejection for the source person.
  await pAction(A, { type: 'create', ids: [F3.id], name: 'People Beta' })
  all = await untilCollected(A, collected => {
    const beta = personByName(collected, 'People Beta')
    return beta && sameIds(facesOf(collected, beta.id), [F3.id])
  }, 'create-from-assigned-face membership')
  const beta = personByName(all, 'People Beta')
  assert.ok(sameIds(facesOf(all, alpha.id), [F1.id, F2.id]), 'create moved faces other than the selected face')
  console.log('OK: creating a person from selected faces moves only those faces')

  // Second owner: enable, collect its own indexed faces, create its person.
  await pPolicy(B, true, (await pStatus(B)).revision)
  assert.equal((await pStatus(B)).indexing, true, 'second owner status.indexing must reflect its face policy')
  let allB = await untilCollected(B,
    collected => facesFor(collected, filesB.b1).length >= 1 && facesFor(collected, filesB.b2).length >= 1,
    'second owner faces after enabling people', 60_000)
  const BF1 = pickFace(allB, filesB.b1, 0)
  const BF2 = pickFace(allB, filesB.b2, 0)
  assert.ok(BF1 && BF2, 'expected indexed faces for the second owner')
  allB = await normalizeUnassigned(B, [BF1.id, BF2.id])
  await pAction(B, { type: 'create', ids: [BF1.id], name: 'People B1' })
  allB = await untilCollected(B, collected => {
    const own = personByName(collected, 'People B1')
    return own && sameIds(facesOf(collected, own.id), [BF1.id])
  }, 'second owner created person')
  const bPerson = personByName(allB, 'People B1')
  console.log('OK: second owner enabled grouping and created its own person from its own faces')

  // Owner isolation in both directions, by reading and by writing.
  const aFaceIds = new Set([F1.id, F2.id, F3.id])
  await assertDeniedPersonFaces(B, alpha.id, aFaceIds, 'second owner reading first owner person')
  await assertDeniedPersonFaces(B, beta.id, aFaceIds, 'second owner reading first owner second person')
  await assertDeniedThumbnail(B, F1.id, 'second owner')
  await assertDeniedPersonFaces(A, bPerson.id, new Set([BF1.id, BF2.id]), 'first owner reading second owner person')
  await assertDeniedThumbnail(A, BF1.id, 'first owner')
  await assertNoLeakInPeopleList(B, new Set([alpha.id, beta.id]), 'second owner people list')
  await assertNoLeakInPeopleList(A, new Set([bPerson.id]), 'first owner people list')

  await call('/system/ai/people/actions', B,
    { revision: (await pStatus(B)).revision, action: { type: 'rename', personId: alpha.id, name: 'People Hijack' } },
    [400, 403, 404, 409])
  allB = await collectAll(B)
  assert.equal(allB.peopleById.get(bPerson.id)?.name, 'People B1', 'foreign rename changed the second owner person')
  await call('/system/ai/people/actions', A,
    { revision: (await pStatus(A)).revision, action: { type: 'rename', personId: bPerson.id, name: 'People Hijack' } },
    [400, 403, 404, 409])
  all = await collectAll(A)
  assert.equal(all.peopleById.get(alpha.id)?.name, 'People Alpha Renamed', 'foreign rename changed the first owner person')
  await call('/system/ai/people/actions', B,
    { revision: (await pStatus(B)).revision, action: { type: 'confirm', ids: [BF2.id], personId: alpha.id } },
    [400, 403, 404, 409])
  allB = await collectAll(B)
  assert.equal(faceById(allB, BF2.id)?.personId ?? null, null, 'cross-owner confirm moved a face')

  // A plain non-admin fixture user (created by vector setup) must not read
  // the primary owner's people book either.
  const thirdSession = await login('vector-third@example.invalid')
  if (thirdSession) {
    const third = thirdSession.accessToken
    const thirdStatus = await probe('/system/ai/people/status', third)
    assert.ok(thirdStatus.status === 403
      || (thirdStatus.status === 200 && thirdStatus.body?.enabled === false),
      'non-admin fixture user must not have people grouping enabled')
    await assertDeniedPersonFaces(third, alpha.id, aFaceIds, 'non-admin reading owner person')
    await assertDeniedThumbnail(third, F1.id, 'non-admin')
  }
  console.log('OK: cross-owner and non-admin reads and writes are denied without side effects')

  // Bulk move, then bulk split back to unassigned. Only the selected faces
  // move in each action, even though two of them share one photo.
  await pAction(A, { type: 'move', ids: [F1.id, F2.id], personId: beta.id })
  all = await collectAll(A)
  assert.ok(sameIds(facesOf(all, beta.id), [F1.id, F2.id, F3.id]), 'bulk move did not move exactly the selected faces')
  const alphaAfterMove = all.peopleById.get(alpha.id)
  assert.ok(!alphaAfterMove || facesOf(all, alpha.id).length === 0, 'bulk move left faces in the source person')
  if (alphaAfterMove) assert.equal(alphaAfterMove.photoCount, 0, 'emptied person kept a stale photo count')

  await pAction(A, { type: 'split', ids: [F1.id, F2.id] })
  all = await collectAll(A)
  assert.equal(faceById(all, F1.id)?.personId ?? null, null, 'split did not unassign the first face')
  assert.equal(faceById(all, F2.id)?.personId ?? null, null, 'split did not unassign the second face')
  assert.ok(sameIds(facesOf(all, beta.id), [F3.id]), 'split moved a face that was not selected')
  console.log('OK: bulk move and bulk split affect exactly the selected faces')

  // Faces pagination with a tiny page size must reassemble the same set.
  const unassignedSmall = await collectFacesView(A, 'unassigned', null, 1)
  const unassignedLarge = await collectFacesView(A, 'unassigned', null, 40)
  assert.ok(unassignedSmall.total >= 2, 'expected at least two unassigned faces for the pagination check')
  assert.ok(sameIds(unassignedSmall.faces, unassignedLarge.faces.map(face => face.id)),
    'paged unassigned faces differ from the full page')
  console.log('OK: paged face collection reassembles the complete unassigned set')

  // The survivor of the following choreography is Beta, normalised to the
  // deterministic cross-stage name. Bulk-confirm the split faces into it.
  await pAction(A, { type: 'rename', personId: beta.id, name: MAIN })
  const mainId = beta.id
  await pAction(A, { type: 'confirm', ids: [F1.id, F2.id], personId: mainId })
  all = await collectAll(A)
  assert.ok(sameIds(facesOf(all, mainId), [F1.id, F2.id, F3.id]), 'bulk confirm did not confirm exactly the selected faces')
  assert.equal(faceById(all, F1.id).confirmed, true, 'bulk-confirmed face is not confirmed')
  assert.equal(all.peopleById.get(mainId).photoCount, 2, 'main person photo count must count unique files')

  // Person view lists newest files first.
  const mainView = await collectFacesView(A, 'person', mainId)
  for (let i = 1; i < mainView.faces.length; i++) {
    assert.ok(mainView.faces[i - 1].date >= mainView.faces[i].date, 'person faces are not newest first')
  }
  console.log('OK: bulk confirm updates membership and counts; person view is newest first')

  // Create the secondary person by moving one face out of the main person.
  await pAction(A, { type: 'create', ids: [F2.id], name: SECONDARY })
  all = await untilCollected(A, collected => {
    const secondary = personByName(collected, SECONDARY)
    return secondary && sameIds(facesOf(collected, secondary.id), [F2.id])
  }, 'secondary person creation')
  const secondaryId = personByName(all, SECONDARY).id
  assert.ok(sameIds(facesOf(all, mainId), [F1.id, F3.id]), 'creating the secondary person moved unselected faces')

  // People pagination with a tiny page size if more than one person exists.
  const peopleSmall = await collectPeople(A, 0, 1)
  if (peopleSmall.total > 1) {
    assert.equal(peopleSmall.people.length, peopleSmall.total, 'paged people collection is incomplete')
    assert.equal(new Set(peopleSmall.people.map(person => person.id)).size, peopleSmall.total,
      'paged people collection contains duplicates')
  }

  // Hide: absent from the normal list and name search, present in the
  // hidden view, and fully reversible. Hidden is not deletion.
  await pAction(A, { type: 'hide', personId: secondaryId, hidden: true })
  let listing = await pPeople(A, { hidden: 0 })
  assert.ok(!listing.items.some(person => person.id === secondaryId), 'hidden person appeared in the normal list')
  listing = await pPeople(A, { hidden: 1 })
  const hiddenPerson = listing.items.find(person => person.id === secondaryId)
  assert.ok(hiddenPerson && hiddenPerson.hidden === true, 'hidden person is missing from the hidden view')
  listing = await pPeople(A, { hidden: 0, q: SECONDARY })
  assert.ok(!listing.items.some(person => person.id === secondaryId), 'hidden person appeared in normal name search')
  listing = await pPeople(A, { hidden: 1, q: SECONDARY })
  assert.ok(listing.items.some(person => person.id === secondaryId), 'hidden person is missing from hidden name search')
  const hiddenDetail = await probe(
    `/system/ai/people/faces?view=person&personId=${encodeURIComponent(secondaryId)}&offset=0&limit=40`, A)
  if (hiddenDetail.status === 200) {
    assert.ok((hiddenDetail.body?.items || []).some(face => face.id === F2.id),
      'hidden person detail lost its face')
  } else {
    assert.ok([403, 404].includes(hiddenDetail.status), `hidden person detail: unexpected HTTP ${hiddenDetail.status}`)
  }
  await pAction(A, { type: 'hide', personId: secondaryId, hidden: false })
  listing = await pPeople(A, { hidden: 0 })
  assert.ok(listing.items.some(person => person.id === secondaryId), 'unhidden person did not return to the normal list')
  console.log('OK: hide removes a person from normal lists and search; unhide restores it')

  // Optional spare observation: confirm it, then reject it from the main
  // person and leave the rejection unassigned for later stages.
  if (spare) {
    await pAction(A, { type: 'confirm', ids: [spare.id], personId: mainId })
    all = await collectAll(A)
    assert.ok(facesOf(all, mainId).some(face => face.id === spare.id), 'spare face could not be confirmed into the main person')
    await pAction(A, { type: 'reject', ids: [spare.id], personId: mainId })
    all = await collectAll(A)
    assert.equal(faceById(all, spare.id)?.personId ?? null, null, 'rejected spare face stayed assigned')
  }

  // F2 was moved away from Main. A merge cannot silently erase its rejection.
  await call('/system/ai/people/actions', A, { revision: (await pStatus(A)).revision,
    action: { type: 'merge', personId: mainId, sourceId: secondaryId } }, 409)
  assert.equal(faceById(await collectAll(A), F2.id).personId, secondaryId)
  // Use the independent B fixtures to prove a non-conflicting merge and undo.
  await pAction(B, { type: 'create', ids: [BF2.id], name: 'People B2' })
  const b2 = personByName(await collectAll(B), 'People B2')
  await pAction(B, { type: 'merge', personId: bPerson.id, sourceId: b2.id })
  const merged = await collectAll(B)
  assert.ok(!merged.peopleById.has(b2.id) && sameIds(facesOf(merged, bPerson.id), [BF1.id, BF2.id]))
  await pAction(B, { type: 'undo' })
  const restored = await collectAll(B)
  assert.ok(sameIds(facesOf(restored, bPerson.id), [BF1.id]) && sameIds(facesOf(restored, b2.id), [BF2.id]))
  assert.equal(restored.peopleById.get(b2.id).name, 'People B2')
  console.log('OK: merge rejects conflicting feedback; undo restores both people after a valid merge')

  // One-level undo of a rename, with canUndo tracking the single level.
  await pAction(A, { type: 'rename', personId: mainId, name: 'People Undo Rename' })
  all = await collectAll(A)
  assert.equal(all.peopleById.get(mainId)?.name, 'People Undo Rename', 'undo-test rename was not applied')
  assert.equal((await pStatus(A)).canUndo, true, 'status.canUndo is false after an undoable rename')
  await pAction(A, { type: 'undo' })
  all = await collectAll(A)
  assert.equal(all.peopleById.get(mainId)?.name, MAIN, 'undo did not restore the previous name')
  assert.equal((await pStatus(A)).canUndo, false, 'status.canUndo must be false after the single undo level is spent')
  console.log('OK: undo of a rename restores the name and spends the single undo level')

  // Undo of a move restores the previous membership and feedback placement.
  await pAction(A, { type: 'move', ids: [F2.id], personId: mainId })
  all = await collectAll(A)
  assert.ok(facesOf(all, mainId).some(face => face.id === F2.id), 'move before undo did not apply')
  await pAction(A, { type: 'undo' })
  all = await collectAll(A)
  assert.ok(facesOf(all, secondaryId).some(face => face.id === F2.id), 'undo of move did not return the face to its person')
  assert.ok(!facesOf(all, mainId).some(face => face.id === F2.id), 'undo of move left the face in the destination')

  // Undo of a bulk split restores every split face.
  await pAction(A, { type: 'split', ids: [F1.id, F3.id] })
  all = await collectAll(A)
  assert.equal(faceById(all, F1.id)?.personId ?? null, null, 'bulk split before undo did not unassign the first face')
  assert.equal(faceById(all, F3.id)?.personId ?? null, null, 'bulk split before undo did not unassign the second face')
  await pAction(A, { type: 'undo' })
  all = await collectAll(A)
  assert.ok(sameIds(facesOf(all, mainId), [F1.id, F3.id]), 'undo of bulk split did not restore both faces')
  console.log('OK: undo of move and bulk split restores the previous memberships')

  // Stale edits: an action and a policy write carrying an older revision are
  // rejected with 409 and leave the newer state untouched.
  const staleRevision = (await pStatus(A)).revision
  await pAction(A, { type: 'rename', personId: mainId, name: 'People Main Stale Check' })
  await call('/system/ai/people/actions', A,
    { revision: staleRevision, action: { type: 'rename', personId: mainId, name: 'People Stale' } }, 409)
  all = await collectAll(A)
  assert.equal(all.peopleById.get(mainId)?.name, 'People Main Stale Check', 'stale action overwrote a newer rename')
  await pPolicy(A, true, staleRevision, 409)
  assert.equal((await pStatus(A)).enabled, true, 'stale policy write changed the enabled state')
  await pAction(A, { type: 'rename', personId: mainId, name: MAIN })
  console.log('OK: stale action and policy revisions are rejected with 409 and change nothing')

  // Private webp face thumbnails, authenticated only.
  await assertThumbnail(A, F1.id, 'owner thumbnail')
  await assertThumbnail(A, F2.id, 'owner thumbnail for the second face of the same photo')
  await assertDeniedThumbnail(null, F1.id, 'unauthenticated', [401, 403])
  console.log('OK: face thumbnails are private authenticated webp crops')

  // Final persisted state for the offline and rebuilt stages: a manual cover
  // on the main person plus the confirmed memberships built above.
  await pAction(A, { type: 'cover', personId: mainId, faceId: F1.id })
  all = await collectAll(A)
  const finalMain = all.peopleById.get(mainId)
  assert.ok(finalMain && finalMain.name === MAIN, 'main person is missing at the end of setup')
  assert.ok(sameIds(facesOf(all, mainId), [F1.id, F3.id]), 'main person membership changed unexpectedly')
  assert.equal(finalMain.manualCover, true, 'final manual cover was not recorded')
  assert.equal(finalMain.coverId, F1.id, 'final manual cover points at the wrong face')
  assert.equal(faceById(all, F3.id).confirmed, true, 'main person face lost its confirmation')
  const finalSecondary = all.peopleById.get(secondaryId)
  assert.ok(finalSecondary && finalSecondary.name === SECONDARY, 'secondary person is missing at the end of setup')
  assert.ok(sameIds(facesOf(all, secondaryId), [F2.id]), 'secondary person membership changed unexpectedly')
  assert.equal(faceById(all, F2.id).confirmed, true, 'secondary person face lost its confirmation')

  // Turn the second owner back off; its policy must persist as disabled and
  // the first owner's book stays untouched.
  await pPolicy(B, false, (await pStatus(B)).revision)
  assert.equal((await pStatus(B)).enabled, false, 'second owner grouping did not disable')
  assert.equal((await pStatus(A)).enabled, true, 'disabling the second owner affected the first owner')
  await assertNoLeakInPeopleList(B, new Set([mainId, secondaryId]), 'disabled second owner people list')
  await assertNoLeakInUnassigned(B, new Set([files.a1, files.a2]), 'disabled second owner faces')
  console.log('OK: setup finished with the main and secondary people persisted for later stages')
}

// --- offline -----------------------------------------------------------------
async function stageOffline() {
  const files = { a1: await fileByName(A, 'vector-a1.png'), a2: await fileByName(A, 'vector-a2.png') }

  // Qdrant is stopped by the parent. People reads and manual corrections are
  // served from MySQL and must keep working.
  const status = await pStatus(A)
  assert.equal(status.enabled, true, 'people grouping must stay enabled during the Qdrant outage')
  assert.equal(status.indexing, true, 'status.indexing must still reflect the stored face policy during the outage')
  assert.equal((await pStatus(B)).enabled, false, 'second owner grouping must stay disabled during the outage')

  const all = await untilCollected(A, collected =>
    personByName(collected, MAIN) && personByName(collected, SECONDARY),
  'people persisted into the outage stage', 60_000)
  const main = personByName(all, MAIN)
  const secondary = personByName(all, SECONDARY)
  const mainFaces = facesOf(all, main.id)
  assert.ok(mainFaces.some(face => face.fileId === files.a1), 'main person lost its first photo during the outage')
  const rejectedFace = mainFaces.find(face => face.fileId === files.a2)
  assert.ok(rejectedFace, 'main person lost its second photo during the outage')
  assert.ok(facesOf(all, secondary.id).some(face => face.fileId === files.a1 && face.slot === 1),
    'secondary person lost its face during the outage')

  await pRetry(A, (await pStatus(A)).revision)
  console.log('OK: people retry is accepted while Qdrant is unavailable')

  // Manual action during the outage: rename the secondary person, then
  // reject one main-person face. Both must be readable immediately.
  await pAction(A, { type: 'rename', personId: secondary.id, name: SECONDARY_OFFLINE })
  const renamed = await pPeople(A, { hidden: 0, q: SECONDARY_OFFLINE })
  assert.ok(renamed.items.some(person => person.id === secondary.id && person.name === SECONDARY_OFFLINE),
    'offline rename was not readable by name search')
  const exactOld = (await collectAll(A)).people.find(person => person.name === SECONDARY)
  assert.equal(exactOld, undefined, 'offline rename left the old name behind')

  await pAction(A, { type: 'reject', ids: [rejectedFace.id], personId: main.id })
  const afterReject = await collectAll(A)
  assert.equal(faceById(afterReject, rejectedFace.id)?.personId ?? null, null,
    'offline reject did not unassign the face')
  assert.ok(!facesOf(afterReject, main.id).some(face => face.id === rejectedFace.id),
    'offline reject left the face in the main person')
  console.log('OK: manual rename and feedback rejection apply during the Qdrant outage')

  // Thumbnails and isolation do not depend on Qdrant either.
  const coverFace = mainFaces.find(face => face.fileId === files.a1)
  await assertThumbnail(A, coverFace.id, 'owner thumbnail during outage')
  await assertDeniedPersonFaces(B, main.id, new Set([coverFace.id, rejectedFace.id]),
    'disabled second owner reading main person during outage')
  await assertDeniedThumbnail(B, coverFace.id, 'disabled second owner during outage')
  await assertNoLeakInPeopleList(B, new Set([main.id, secondary.id]), 'second owner people list during outage')
  assert.equal((await pStatus(A)).enabled, true, 'outage actions changed the enabled state')
  console.log('OK: outage stage kept core people operations working without Qdrant')
}

// --- rebuilt -----------------------------------------------------------------
async function stageRebuilt() {
  const files = { a1: await fileByName(A, 'vector-a1.png'), a2: await fileByName(A, 'vector-a2.png') }

  // Qdrant was emptied and rebuilt from MySQL by the vector stage. The
  // people book, feedback and manual cover live in MySQL and must survive.
  const status = await pStatus(A)
  assert.equal(status.enabled, true, 'people grouping must stay enabled after the rebuild')
  assert.equal(status.indexing, true, 'status.indexing must reflect the face policy after the rebuild')
  assert.equal((await pStatus(B)).enabled, false, 'second owner grouping must stay disabled after the rebuild')

  const all = await untilCollected(A, collected =>
    personByName(collected, MAIN) && personByName(collected, SECONDARY_OFFLINE),
  'people restored after the Qdrant rebuild', 60_000)
  const main = personByName(all, MAIN)
  const secondary = personByName(all, SECONDARY_OFFLINE)
  assert.equal(all.people.find(person => person.name === SECONDARY), undefined,
    'the pre-outage secondary name reappeared after the rebuild')

  const mainFaces = facesOf(all, main.id)
  assert.ok(mainFaces.some(face => face.fileId === files.a1), 'rebuilt main person lost its first photo')
  assert.ok(!mainFaces.some(face => face.fileId === files.a2),
    'the face rejected during the outage was automatically returned to the main person after the rebuild')
  const rejectedFace = facesFor(all, files.a2, 0)[0]
  assert.ok(rejectedFace, 'rejected face observation disappeared after the rebuild')
  assert.notEqual(rejectedFace.personId, main.id, 'rejected face is assigned to the main person after the rebuild')

  assert.ok(facesOf(all, secondary.id).some(face => face.fileId === files.a1 && face.slot === 1),
    'rebuilt secondary person lost the face confirmed during setup')
  const secondaryFace = facesOf(all, secondary.id).find(face => face.fileId === files.a1 && face.slot === 1)
  assert.equal(secondaryFace.confirmed, true, 'rebuilt secondary face lost its confirmation')

  const rebuiltMain = all.peopleById.get(main.id)
  assert.equal(rebuiltMain.manualCover, true, 'manual cover was lost during the rebuild')
  const coverFace = faceById(all, rebuiltMain.coverId)
  assert.ok(coverFace && coverFace.fileId === files.a1, 'manual cover does not resolve to a rebuilt face')

  const byMainName = await pPeople(A, { hidden: 0, q: MAIN })
  assert.ok(byMainName.items.some(person => person.id === main.id), 'main person is not findable by name after the rebuild')
  const bySecondaryName = await pPeople(A, { hidden: 0, q: SECONDARY_OFFLINE })
  assert.ok(bySecondaryName.items.some(person => person.id === secondary.id),
    'offline-renamed person is not findable by name after the rebuild')
  console.log('OK: people, offline rename, remembered rejection and manual cover survived the rebuild')

  await assertThumbnail(A, mainFaces.find(face => face.fileId === files.a1).id, 'owner thumbnail after rebuild')
  await assertDeniedPersonFaces(B, main.id, new Set(mainFaces.map(face => face.id)),
    'disabled second owner reading main person after rebuild')
  await assertDeniedThumbnail(B, mainFaces.find(face => face.fileId === files.a1).id,
    'disabled second owner after rebuild')
  await assertNoLeakInPeopleList(B, new Set([main.id, secondary.id]), 'second owner people list after rebuild')
  await assertNoLeakInUnassigned(B, new Set([files.a1, files.a2]), 'second owner faces after rebuild')
  console.log('OK: rebuilt people book stays isolated to its owner')

  // Reset deletes the whole people book and turns grouping off. A stale
  // reset revision is still rejected, and old face thumbnails stop serving.
  const doomedFaceId = mainFaces.find(face => face.fileId === files.a1).id
  const preResetRevision = (await pStatus(A)).revision
  await pReset(A, preResetRevision)
  const afterReset = await pStatus(A)
  assert.equal(afterReset.enabled, false, 'reset must turn people grouping off')
  assert.equal(afterReset.canUndo, false, 'reset must discard the undo history')
  await pReset(A, preResetRevision, 409)

  for (const hidden of [0, 1]) {
    const { status: listStatus, body } = await probe(`/system/ai/people/people?hidden=${hidden}&offset=0&limit=40`, A)
    if (listStatus === 200) assert.equal(body?.total, 0, `reset left people in the hidden=${hidden} list`)
    else assert.ok([403, 404].includes(listStatus), `people list after reset: unexpected HTTP ${listStatus}`)
  }
  for (const view of ['unassigned', 'review']) {
    const { status: facesStatus, body } = await probe(`/system/ai/people/faces?view=${view}&offset=0&limit=40`, A)
    if (facesStatus === 200) assert.equal(body?.total, 0, `reset left faces in the ${view} view`)
    else assert.ok([403, 404].includes(facesStatus), `${view} faces after reset: unexpected HTTP ${facesStatus}`)
  }
  await assertDeniedThumbnail(A, doomedFaceId, 'owner after reset')
  assert.equal((await pStatus(B)).enabled, false, 'resetting the first owner affected the second owner')
  console.log('OK: reset removed the people book, disabled grouping and rejected a stale reset')
}

if (stage === 'setup') await stageSetup()
else if (stage === 'offline') await stageOffline()
else await stageRebuilt()
