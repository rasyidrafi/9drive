import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { faceGrant, faceGrantS, faceGrantX, faceResult } from './face-fixture.mjs'
import { aiRegistration, claimFrom, completion, readCatalog } from './ai-fixture.mjs'

// Synthetic vector index E2E (fixture embeddings and canonical face space).
// Stages: setup (Qdrant up) -> offline (Qdrant stopped) -> recover
// (restarted, data kept) -> rebuilt (data volume emptied, restarted).
// Cross-stage state is deterministic "vector-*.png" filenames only; job and
// file IDs are re-resolved through owner-scoped APIs each stage. Never log
// tokens, user IDs, job IDs, vectors, scores payloads or response bodies.
const origin = 'http://frontend/api'
const qdrantOrigin = 'http://qdrant:6333'
const stage = process.argv[2]
assert.ok(['setup', 'offline', 'recover', 'rebuilt', 'people', 'people-profiles', 'people-offline', 'people-recover'].includes(stage),
  'usage: bun vector-smoke.mjs <setup|offline|recover|rebuilt|people|people-profiles|people-offline|people-recover>')
const password = process.env.FIXTURE_PASSWORD
assert.ok(password, 'FIXTURE_PASSWORD is required')
const modelId = 'fixture'
const WRITE_TIMEOUT = 20_000

async function call(path, token, data, expected = 200, lease, method) {
  const response = await fetch(`${origin}${path}`, {
    method: method ?? (data === undefined ? 'GET' : 'POST'),
    headers: {
      ...(path.startsWith('/worker/v2/ai/') && { 'X-AI-Schema-Version': '4' }), ...(token && { Authorization: `Bearer ${token}` }),
      ...(lease && { 'X-Worker-Lease': lease }),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data && JSON.stringify(data),
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  assert.ok([expected].flat().includes(response.status), `${path.split('/').at(-1)}: unexpected HTTP ${response.status}`)
  if (path.startsWith('/worker') || path.startsWith('/system/ai')) assert.match(response.headers.get('cache-control') || '', /no-store/)
  if (response.status >= 400 || response.status === 204) return
  if (path.endsWith('/input')) {
    assert.equal(response.headers.get('content-type'), 'image/webp')
    const frame = Buffer.from(await response.arrayBuffer())
    assert.equal(frame.toString('ascii', 8, 12), 'WEBP')
    return frame
  }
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

const manage = (path, ...args) => call(`/system/ai${path}`, ...args)
const work = (path, ...args) => call(`/worker/v2/ai${path}`, ...args)
const vec = (path, ...args) => call(`/system/ai/vector${path}`, ...args)

async function login(email) {
  const body = await raw('/auth/login', { email, password }, [200, 401])
  return body?.accessToken ? body : null
}

// The first fixture account is created by smoke.mjs. The second fixture user
// must be promoted to admin by the parent, e.g.:
//   UPDATE users SET role='admin' WHERE email='vector-second@example.invalid'
// (VECTOR_SECOND_EMAIL overrides the address when the parent promotes and
// renames/selects a different fixture account.)
async function secondOwner() {
  const email = process.env.VECTOR_SECOND_EMAIL || 'vector-second@example.invalid'
  let session = await login(email)
  if (!session) {
    await raw('/auth/register', { email, name: 'Vector second', password }, [201, 409])
    session = await login(email)
  }
  assert.ok(session?.accessToken, 'second fixture user could not authenticate')
  const probe = await fetch(`${origin}/system/ai/vector/status`, {
    headers: { Authorization: `Bearer ${session.accessToken}` }, signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  assert.ok([200, 503].includes(probe.status),
    `second fixture user is not an admin yet; promote it with: UPDATE users SET role='admin' WHERE email='${email}'`)
  return session
}

const ownerSession = await login('owner@example.invalid')
assert.ok(ownerSession, 'primary fixture owner could not authenticate')
const A = ownerSession.accessToken
const secondSession = await secondOwner()
const B = secondSession.accessToken
const catalog = await readCatalog(() => manage('/profiles', A))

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

function pngChunk(type, bytes) {
  const chunk = Buffer.alloc(12 + bytes.length)
  chunk.writeUInt32BE(bytes.length)
  chunk.write(type, 4)
  bytes.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function fixturePng(seed) {
  const width = 96
  const height = 96
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // 8-bit grayscale, non-interlaced
  const pixels = Buffer.alloc((width + 1) * height, 75)
  for (let y = 0; y < height; y++) {
    pixels[y * (width + 1)] = 0
    if (seed) for (let x = 0; x < width; x++) {
      pixels[y * (width + 1) + x + 1] = (x * (seed + 13) ^ y * (seed * 7 + 3)) & 255
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function upload(token, fileName, seed = 0) {
  const bytes = fixturePng(seed)
  const { sessionId } = await call('/uploads/resumable/init', token,
    { fileName, mimeType: 'image/png', sizeBytes: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex'), allowDuplicate: true }, 201)
  const response = await fetch(`${origin}/uploads/resumable/chunk/${sessionId}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
    },
    body: bytes,
    signal: AbortSignal.timeout(WRITE_TIMEOUT),
  })
  assert.equal(response.status, 201, 'fixture upload failed')
  const { status, file } = await response.json()
  assert.equal(status, 'completed')
  assert.ok(file?.id, 'upload returned no file')
  return file.id
}

async function fileByName(token, fileName) {
  const { files } = await call(`/files?q=${encodeURIComponent(fileName)}`, token)
  const matches = (files || []).filter(file => file.name === fileName)
  assert.equal(matches.length, 1, `expected one active fixture file named ${fileName}`)
  return matches[0].id
}

async function tasksFor(token, fileId) {
  return (await manage(`/files/${fileId}/tasks`, token)).tasks
}

async function jobOf(token, fileName, task, revision) {
  const fileId = await fileByName(token, fileName)
  const row = (await tasksFor(token, fileId)).find(entry => entry.task === task)
  const profile = grant(task, revision)
  const job = row?.jobs.find(entry => entry.modelId === profile.modelId && entry.modelRevision === profile.modelRevision)
  assert.ok(job, `missing ${task} ${revision} job for ${fileName}`)
  return { jobId: job.id, resultId: job.resultId, fileId }
}

function grant(task, revision) {
  return task === faceGrant.task
    ? ({ s: faceGrantS, x: faceGrantX }[revision] ?? faceGrant)
    : { task, modelId, modelRevision: revision }
}

async function makeWorker(token, task, revision) {
  const target = grant(task, revision)
  const name = `vector3-${stage}-${token === A ? 'a' : 'b'}-${task === 'face.analysis' ? 'face' : 'img'}-${revision}`
  const { worker, enrollmentToken } = await manage('/workers', token, {
    name, grants: [target], maxConcurrency: 1,
    ...(task === 'face.analysis' && { faceConsent: true }),
  }, 201)
  const { credential } = await work('/register', null,
    { enrollmentToken, ...aiRegistration, grants: [target] }, 201)
  const { accessToken } = await work('/session', credential, {})
  await work('/heartbeat', accessToken, { ...aiRegistration, capabilities: {} })
  return { workerId: worker.id, token: accessToken, grant: target, profile: catalog(target), revision }
}

async function enqueue(token, worker, fileId) {
  const body = { workerId: worker.workerId, fileIds: [fileId], grant: worker.grant,
    ...(worker.grant.task === 'face.analysis' && { faceConsent: true }) }
  return manage('/jobs', token, body, 202)
}

async function claimOnly(workerToken) {
  const job = claimFrom(await work('/claim', workerToken, { waitSeconds: 0 }))
  if (job) await work(`/jobs/${job.id}/input`, workerToken, undefined, 200, job.leaseToken)
  return job
}

async function completeJob(workerToken, job, result, expected = 200, lease = job.leaseToken) {
  return work(`/jobs/${job.id}/complete`, workerToken, completion(result), expected, lease)
}

async function runJob(ownerToken, worker, fileName, result, expected = 200, automatic = false) {
  const fileId = await fileByName(ownerToken, fileName)
  if (!automatic) assert.equal((await enqueue(ownerToken, worker, fileId)).queued, 1, `enqueue ${fileName}`)
  else await until(async () => (await tasksFor(ownerToken, fileId)).find(row => row.task === worker.grant.task)
    ?.jobs.some(job => job.status === 'queued' && job.modelId === worker.grant.modelId &&
      job.modelRevision === worker.grant.modelRevision), 'automatic job queued for exact profile')
  const { jobId } = await jobOf(ownerToken, fileName, worker.grant.task, worker.revision)
  const job = automatic ? await until(() => claimOnly(worker.token), 'automatic job claimed') : await claimOnly(worker.token)
  assert.ok(job && job.id === jobId && job.task === worker.grant.task, `lease for ${fileName}`)
  const published = await completeJob(worker.token, job, result, expected)
  const saved = await jobOf(ownerToken, fileName, worker.grant.task, worker.revision)
  if (expected === 200) {
    assert.equal(published.status, 'completed')
    assert.ok(saved.resultId && saved.resultId !== jobId, 'published result has an ID distinct from its job')
  } else {
    assert.ok(!saved.resultId, 'invalid result must not be published')
    await work(`/jobs/${jobId}/fail`, worker.token, { code: 'INFERENCE_FAILED', retryable: false }, 200, job.leaseToken)
  }
  return saved.resultId
}

async function claimJob(ownerToken, worker, fileName) {
  const { jobId } = await jobOf(ownerToken, fileName, worker.grant.task, worker.revision)
  const job = await claimOnly(worker.token)
  assert.ok(job && job.id === jobId, `lease for reprocessed ${fileName}`)
  return job
}

const reprocess = (token, jobId, resultId, face = false) =>
  manage(`/jobs/${jobId}/reprocess`, token, { consent: true, expectedResultId: resultId, ...(face && { faceConsent: true }) })
const deleteResult = (token, jobId, expected = 200) =>
  manage(`/jobs/${jobId}/result`, token, undefined, expected, undefined, 'DELETE')

async function search(token, resultId, slot, limit = 10, expected = 200) {
  const body = await vec('/search', token, { resultId, slot, limit }, expected)
  if (![expected].flat().includes(200)) return body
  assert.ok(Array.isArray(body?.matches), 'search response has no matches array')
  assert.ok(!JSON.stringify(body).includes('"vector"'), 'search exposed vector data')
  for (const match of body.matches) {
    assert.deepEqual(Object.keys(match).sort(), ['fileId', 'resultId', 'score', 'slot'])
    assert.ok(Number.isFinite(match.score) && Number.isInteger(match.slot) && match.slot >= 0)
  }
  for (let i = 1; i < body.matches.length; i++) {
    assert.ok(body.matches[i - 1].score >= body.matches[i].score - 1e-9, 'search scores are not ranked descending')
  }
  return body.matches
}

async function status(token, expected = 200) {
  const body = await vec('/status', token, undefined, expected)
  if (![expected].flat().includes(200)) return body
  assert.equal(typeof body.healthy, 'boolean')
  for (const field of ['indexed', 'pending', 'failed', 'cleanupPending', 'points']) {
    assert.equal(typeof body[field], 'number', `status.${field} must be a number`)
  }
  assert.ok(!JSON.stringify(body).includes('"vector"'), 'status exposed vector data')
  return body
}

async function policy(token) {
  return vec('/policy', token)
}

async function putPolicy(token, image, face) {
  const body = await vec('/policy', token, { image, face }, 200, undefined, 'PUT')
  assert.equal(body.image, image)
  assert.equal(body.face, face)
  assert.ok(!JSON.stringify(body).includes('"vector"'), 'policy exposed vector data')
  return body
}

const near = (a, b) => Math.abs(a - b) < 0.01
const hasMatch = (matches, fileId, slot) => matches.some(m => m.fileId === fileId && m.slot === slot)
const matchFor = (matches, fileId, slot) => matches.find(m => m.fileId === fileId && m.slot === slot)

function assertRanking(matches, expected, label) {
  assert.ok(matches.length === expected.length && matches.every((m, i) => m.fileId === expected[i].fileId), `${label}: ranking`)
  expected.forEach((entry, index) => {
    assert.equal(matches[index].slot, entry.slot ?? 0, `${label}: slot`)
    assert.ok(near(matches[index].score, entry.score), `${label}: score`)
  })
}

// Raw Qdrant inspection (best effort discovery of collection names).
async function qdrantJson(path, data, method = 'POST') {
  const response = await fetch(`${qdrantOrigin}${path}`, {
    method,
    headers: {
      ...(process.env.AI_QDRANT_API_KEY && { 'api-key': process.env.AI_QDRANT_API_KEY }),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data && JSON.stringify(data),
    signal: AbortSignal.timeout(10_000),
  })
  assert.ok(response.ok, `qdrant ${path.split('/')[1]}: HTTP ${response.status}`)
  return response.json()
}

async function ownerIndex(ownerId) {
  const { result: { collections } } = await qdrantJson('/collections', undefined, 'GET')
  const byResult = new Map()
  const collectionsByResult = new Map()
  const fileIds = new Set()
  let total = 0
  for (const { name } of collections) {
    const filter = { must: [{ key: 'ownerId', match: { value: ownerId } }] }
    const counted = await qdrantJson(`/collections/${encodeURIComponent(name)}/points/count`, { filter, exact: true })
    total += counted.result.count
    let offset
    do {
      const page = await qdrantJson(`/collections/${encodeURIComponent(name)}/points/scroll`,
        { filter, limit: 255, offset, with_payload: true, with_vector: false })
      for (const point of page.result.points) {
        const resultId = point.payload?.resultId
        assert.ok(resultId, 'vector point must reference an immutable result')
        byResult.set(resultId, (byResult.get(resultId) || 0) + 1)
        collectionsByResult.set(resultId, name)
        fileIds.add(point.payload.fileId)
      }
      offset = page.result.next_page_offset
    } while (offset !== undefined && offset !== null)
  }
  return { total, byResult, collectionsByResult, fileIds }
}

const imgResult = vector => ({ vector })

// Deterministic fixture layout.
const filesA = {
  a1: 'vector-a1.png', a2: 'vector-a2.png', a3: 'vector-a3.png', a4: 'vector-a4.png',
  a5: 'vector-a5.png', del: 'vector-del.png', del2: 'vector-del2.png', stale: 'vector-stale.png',
  off1: 'vector-off1.png',
}
const filesB = { b1: 'vector-b1.png', b2: 'vector-b2.png', boff: 'vector-boff.png' }

async function uploadAll(token, names) {
  for (const name of names) {
    const existing = await call(`/files?q=${encodeURIComponent(name)}`, token).catch(() => null)
    if (!existing?.files?.some(file => file.name === name)) await upload(token, name)
  }
}

async function ensureSecondBucket() {
  const bucket = 'e2e-vector'
  assert.equal((await fetch(`http://s3:5000/${bucket}`, { method: 'PUT' })).ok, true)
  await call('/connected-accounts/s3', B, {
    name: 'Vector fixture', endpoint: 'http://s3:5000', bucket, region: 'us-east-1',
    forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test',
  }, 201)
}

async function disableAutomation() {
  const before = await manage('/policy', A)
  await manage('/policy', A, {
    policyVersion: before.policyVersion,
    consent: false, faceConsent: false, videoFaceConsent: false,
    tasks: before.tasks.map(row => ({ ...row, enabled: false })),
  }, 200, undefined, 'PUT')
}

async function pollSearch(token, resultId, slot, predicate, label, timeout = 30_000) {
  return until(async () => {
    const matches = await search(token, resultId, slot, 10, [200, 404, 503]).then(value => value, () => null)
    const rows = Array.isArray(matches) ? matches : null
    return rows && predicate(rows) ? rows : null
  }, label, timeout)
}

async function pollStatusPoints(token, points, label, timeout = 30_000) {
  return until(async () => {
    const body = await status(token, [200, 503]).then(value => value, () => null)
    return body?.healthy === true && body.points === points && body.pending === 0 ? body : null
  }, label, timeout)
}

async function pollRawPoints(ownerId, points, label, timeout = 30_000) {
  return until(async () => {
    const index = await ownerIndex(ownerId)
    return index.total === points ? index : null
  }, label, timeout)
}

async function setup() {
  await disableAutomation()
  assert.deepEqual({ image: (await policy(A)).image, face: (await policy(A)).face },
    { image: false, face: false }, 'vector policy defaults must be opt-in')
  assert.deepEqual({ image: (await policy(B)).image, face: (await policy(B)).face },
    { image: false, face: false }, 'vector policy defaults must be opt-in for second owner')

  // Owner-admin gate: a plain registered user gets no vector routes.
  let third = await login('vector-third@example.invalid')
  if (!third) {
    await raw('/auth/register', { email: 'vector-third@example.invalid', name: 'Vector third', password }, [201, 409])
    third = await login('vector-third@example.invalid')
  }
  assert.ok(third?.accessToken, 'third fixture user could not authenticate')
  await status(third.accessToken, 403)
  await search(third.accessToken, randomUUID(), 0, 10, 403)
  console.log('OK: vector routes are owner-admin only and policies default to off')

  await ensureSecondBucket()
  await uploadAll(A, Object.values(filesA).filter(name => name !== filesA.off1))
  await uploadAll(B, [filesB.b1, filesB.b2])

  const workersA = {
    imgV1: await makeWorker(A, 'image.embedding', 'v1'),
    faceV1: await makeWorker(A, 'face.analysis', 'v1'),
    imgV2: await makeWorker(A, 'image.embedding', 'v2'),
  }
  const workersB = {
    imgV1: await makeWorker(B, 'image.embedding', 'v1'),
    faceV1: await makeWorker(B, 'face.analysis', 'v1'),
  }

  await putPolicy(A, true, false)
  await putPolicy(B, true, true)

  // Owner A images (v1) plus the v2 pair on a1. a5 uses a wrong dimension.
  const jobs = {}
  jobs.a1ImgV1 = await runJob(A, workersA.imgV1, filesA.a1, imgResult([1, 0, 0]))
  jobs.a1ImgV2 = await runJob(A, workersA.imgV2, filesA.a1, imgResult([0, 0, 1]))
  jobs.a2ImgV1 = await runJob(A, workersA.imgV1, filesA.a2, imgResult([0.8, 0.6, 0]))
  jobs.a3ImgV1 = await runJob(A, workersA.imgV1, filesA.a3, imgResult([0, 1, 0]))
  jobs.a4ImgV1 = await runJob(A, workersA.imgV1, filesA.a4, imgResult([-1, 0, 0]))
  assert.ok(!await runJob(A, workersA.imgV1, filesA.a5, imgResult([1, 0]), 400), 'wrong dimension must not publish')
  jobs.delImgV1 = await runJob(A, workersA.imgV1, filesA.del, imgResult([0.6, 0.8, 0]))
  // Owner A faces (stored, but not indexed while face policy is off).
  jobs.a1FaceV1 = await runJob(A, workersA.faceV1, filesA.a1, faceResult([[1, 0, 0], [0, 1, 0]]))
  jobs.a2FaceV1 = await runJob(A, workersA.faceV1, filesA.a2, faceResult([[0.96, 0.28, 0], [0, 0, 1]]))
  jobs.a3FaceV1 = await runJob(A, workersA.faceV1, filesA.a3, faceResult([]))
  jobs.delFaceV1 = await runJob(A, workersA.faceV1, filesA.del, faceResult([[0.6, 0.8, 0]]))
  // Owner B fixtures.
  jobs.b1ImgV1 = await runJob(B, workersB.imgV1, filesB.b1, imgResult([1, 0, 0]))
  jobs.b2ImgV1 = await runJob(B, workersB.imgV1, filesB.b2, imgResult([0.96, 0.28, 0]))
  jobs.b1FaceV1 = await runJob(B, workersB.faceV1, filesB.b1, faceResult([[1, 0, 0]]))
  jobs.b2FaceV1 = await runJob(B, workersB.faceV1, filesB.b2, faceResult([[0.28, 0.96, 0]]))

  const id = {
    a1: await fileByName(A, filesA.a1), a2: await fileByName(A, filesA.a2),
    a3: await fileByName(A, filesA.a3), a4: await fileByName(A, filesA.a4),
    a5: await fileByName(A, filesA.a5), del: await fileByName(A, filesA.del),
    b1: await fileByName(B, filesB.b1), b2: await fileByName(B, filesB.b2),
  }

  const ranked = await pollSearch(A, jobs.a1ImgV1, 0,
    rows => rows.length === 4 && rows[0].fileId === id.a2, 'image ranking after indexing')
  assertRanking(ranked, [
    { fileId: id.a2, score: 0.8 }, { fileId: id.del, score: 0.6 },
    { fileId: id.a3, score: 0 }, { fileId: id.a4, score: -1 },
  ], 'image ranking')
  assert.ok(!ranked.some(m => m.resultId === jobs.a1ImgV1), 'image search must exclude self')
  assert.ok(!ranked.some(m => [jobs.b1ImgV1, jobs.b2ImgV1].includes(m.resultId)), 'image search leaked another owner')
  assert.ok(!ranked.some(m => m.fileId === id.a5), 'wrong-dimension vector was indexed')
  assert.deepEqual((await search(A, jobs.a1ImgV1, 0, 2)).map(m => m.fileId), [id.a2, id.del], 'image limit=2')
  assert.equal((await search(A, jobs.a1ImgV1, 0, 1)).length, 1, 'image limit=1')
  console.log('OK: image ranking, self exclusion, limit and owner isolation')

  await pollStatusPoints(A, 6, 'only configured, consented image points')
  await search(A, jobs.a1FaceV1, 0, 10, 404)
  const rawBeforeFaces = await ownerIndex(ownerSession.user.id)
  for (const [key, resultId] of Object.entries(jobs)) {
    if (/Face/.test(key)) assert.equal(rawBeforeFaces.byResult.get(resultId) || 0, 0, `face points indexed without opt-in: ${key}`)
  }
  const bad = await jobOf(A, filesA.a5, 'image.embedding', 'v1')
  await vec('/search', A, { jobId: jobs.a1ImgV1, slot: 0, limit: 10 }, 400)
  await search(A, bad.jobId, 0, 10, 404)
  console.log('OK: face indexing requires separate opt-in; wrong dimension rejected before publication')

  await putPolicy(A, true, true)
  const faces = await pollSearch(A, jobs.a1FaceV1, 0,
    rows => rows.length >= 2 && rows[0].fileId === id.a2 && rows[0].slot === 0
      && hasMatch(rows, id.del, 0) && hasMatch(rows, id.a2, 1) && hasMatch(rows, id.a1, 1), 'face catchup after opt-in')
  assert.ok(hasMatch(faces, id.a1, 1), 'another face in the same image is a distinct point')
  assert.ok(!faces.some(m => m.resultId === jobs.a1FaceV1 && m.slot === 0), 'face search must exclude self slot')
  assert.ok(near(matchFor(faces, id.a2, 0).score, 0.96), 'face top score')
  assert.ok(near(matchFor(faces, id.del, 0).score, 0.6), 'face stored point score')
  assert.ok(!faces.some(m => [jobs.b1FaceV1, jobs.b2FaceV1].includes(m.resultId)), 'face search leaked another owner')
  const slot1 = await pollSearch(A, jobs.a1FaceV1, 1,
    rows => rows.length >= 1 && rows[0].fileId === id.del && rows[0].slot === 0, 'second face slot catchup')
  assert.ok(slot1.length >= 2 && slot1[0].fileId === id.del && slot1[0].slot === 0, 'second face slot is searchable')
  assert.ok(!slot1.some(m => m.resultId === jobs.a1FaceV1 && m.slot === 1), 'face search must exclude queried slot')
  await search(A, jobs.a1FaceV1, 9, 10, 404)
  await search(A, jobs.a3FaceV1, 0, 10, 404)
  await search(A, jobs.a1ImgV1, 1, 10, 404)
  console.log('OK: multi-face indexing, zero-face ineligibility, face ranking and slot rules')

  // Revision spaces never mix, even at equal dimension.
  assert.deepEqual(await search(A, jobs.a1ImgV2, 0, 10), [], 'v2 image search must stay in v2 space')
  assert.ok(!ranked.some(m => m.resultId === jobs.a1ImgV2), 'v1 image search leaked v2 space')
  console.log('OK: model revision spaces are isolated at equal dimension')

  // Foreign and missing references are indistinguishable 404s.
  await search(B, jobs.a1ImgV1, 0, 10, 404)
  await search(A, jobs.b1ImgV1, 0, 10, 404)
  await search(B, jobs.a1FaceV1, 0, 10, 404)
  await search(A, jobs.b1FaceV1, 0, 10, 404)
  await search(A, randomUUID(), 0, 10, 404)
  await manage(`/files/${await fileByName(B, filesB.b1)}/tasks`, A, undefined, 404)
  const bRanked = await pollSearch(B, jobs.b1ImgV1, 0,
    rows => rows.length === 1 && rows[0].fileId === id.b2, 'second owner image ranking')
  assert.ok(near(bRanked[0].score, 0.96))
  console.log('OK: foreign, missing and cross-owner references are rejected')

  // Stale lease, replay and conflicting completion on a disposable job.
  const staleFile = await fileByName(A, filesA.stale)
  assert.equal((await enqueue(A, workersA.imgV1, staleFile)).queued, 1)
  const staleJobId = (await jobOf(A, filesA.stale, 'image.embedding', 'v1')).jobId
  const firstLease = await claimOnly(workersA.imgV1.token)
  assert.ok(firstLease?.id === staleJobId, 'stale fixture lease')
  await completeJob(workersA.imgV1.token, firstLease, imgResult([0, 0, 1]))
  const initial = await jobOf(A, filesA.stale, 'image.embedding', 'v1')
  await completeJob(workersA.imgV1.token, firstLease, imgResult([0, 0, 1]))
  assert.ok(initial.resultId && initial.resultId === (await jobOf(A, filesA.stale, 'image.embedding', 'v1')).resultId,
    'replay retains the published result')
  await completeJob(workersA.imgV1.token, firstLease, imgResult([1, 0, 0]), 409)
  await manage(`/jobs/${staleJobId}/reprocess`, A, { consent: true }, 409)
  assert.equal((await reprocess(A, staleJobId, initial.resultId)).queued, 1)
  assert.ok((await manage(`/jobs/${staleJobId}`, A)).job.resultId === initial.resultId, 'queued replacement retains live result')
  const failedAttempt = await claimJob(A, workersA.imgV1, filesA.stale)
  await work(`/jobs/${staleJobId}/fail`, workersA.imgV1.token, { code: 'INFERENCE_FAILED', retryable: false }, 200, failedAttempt.leaseToken)
  const afterFailure = (await manage(`/jobs/${staleJobId}`, A)).job
  assert.ok(afterFailure.status === 'failed' && afterFailure.resultId === initial.resultId, 'failed replacement retains live result')
  await pollSearch(A, initial.resultId, 0, rows => rows.length > 0, 'failed replacement leaves published result searchable')
  assert.equal((await manage(`/jobs/${staleJobId}/retry`, A, {})).queued, 1)
  const secondLease = await claimJob(A, workersA.imgV1, filesA.stale)
  await completeJob(workersA.imgV1.token, secondLease, imgResult([0.6, 0.8, 0]), [404, 409], firstLease.leaseToken)
  await completeJob(workersA.imgV1.token, secondLease, imgResult([0.28, 0.96, 0]))
  const replaced = await jobOf(A, filesA.stale, 'image.embedding', 'v1')
  assert.ok(replaced.resultId && replaced.resultId !== initial.resultId, 'changed output publishes a new result ID')
  await search(A, initial.resultId, 0, 10, 404)
  await pollSearch(A, replaced.resultId, 0, rows => rows.length > 0, 'stale fixture indexed')
  assert.equal((await deleteResult(A, staleJobId)).status, 'deleted')
  await pollSearch(A, jobs.a1ImgV1, 0,
    rows => rows.length === 4 && !rows.some(m => m.fileId === staleFile), 'deleted stale result removed from index')
  console.log('OK: replay, stale lease and conflicting completion are rejected')

  // Reprocessing with fewer faces replaces points instead of duplicating.
  const a2FaceJobId = (await jobOf(A, filesA.a2, 'face.analysis', 'v1')).jobId
  assert.equal((await reprocess(A, a2FaceJobId, jobs.a2FaceV1, true)).queued, 1)
  const shrunk = await claimJob(A, workersA.faceV1, filesA.a2)
  await completeJob(workersA.faceV1.token, shrunk, faceResult([[0.28, 0.96, 0]]))
  const shrunkResult = await jobOf(A, filesA.a2, 'face.analysis', 'v1')
  assert.ok(shrunkResult.resultId && shrunkResult.resultId !== jobs.a2FaceV1)
  const shrunkIndex = await until(async () => {
    const index = await ownerIndex(ownerSession.user.id)
    return index.byResult.get(shrunkResult.resultId) === 1 && !index.byResult.has(jobs.a2FaceV1) ? index : null
  }, 'shrunk face job keeps exactly one point')
  assert.ok(shrunkIndex)
  const afterShrink = await pollSearch(A, jobs.a1FaceV1, 0, rows => {
    const match = matchFor(rows, id.a2, 0)
    return match && near(match.score, 0.28) && !rows.some(m => m.fileId === id.a2 && m.slot === 1)
  }, 'shrunk face point replaces stale vectors')
  assert.ok(afterShrink)
  console.log('OK: reprocess shrink updates face points without stale slots')

  // Deleting one result removes only that space entry.
  const delFaceJobId = (await jobOf(A, filesA.del, 'face.analysis', 'v1')).jobId
  assert.equal((await deleteResult(A, delFaceJobId)).status, 'deleted')
  await pollSearch(A, jobs.a1FaceV1, 0, rows => !rows.some(m => m.fileId === id.del), 'deleted face result leaves face index')
  assert.ok(hasMatch(await search(A, jobs.a1ImgV1, 0, 10), id.del, 0), 'deleted face result must keep image point')
  console.log('OK: result deletion removes only the deleted vector entry')

  // Trash hides a file immediately; permanent deletion removes its points.
  const del2Id = await fileByName(A, filesA.del2)
  const del2Img = await runJob(A, workersA.imgV1, filesA.del2, imgResult([0.6, 0.8, 0]))
  const del2Face = await runJob(A, workersA.faceV1, filesA.del2, faceResult([[0.6, 0.8, 0]]))
  await pollSearch(A, jobs.a1ImgV1, 0, rows => hasMatch(rows, del2Id, 0), 'disposable file indexed before trash')
  await pollSearch(A, jobs.a1FaceV1, 0, rows => hasMatch(rows, del2Id, 0), 'face indexed before trash')
  assert.equal((await call('/files/batch', A, { fileIds: [del2Id] }, 200, undefined, 'DELETE')).deleted, 1)
  for (const resultId of [jobs.a1ImgV1, jobs.a1FaceV1]) {
    assert.ok(!hasMatch(await search(A, resultId, 0), del2Id, 0), 'trash hides stale candidates immediately')
  }
  assert.equal((await call('/files/batch/permanent', A, { fileIds: [del2Id] }, 200, undefined, 'DELETE')).deleted, 1)
  await until(async () => {
    const index = await ownerIndex(ownerSession.user.id)
    return !index.byResult.has(del2Img) && !index.byResult.has(del2Face) ? index : null
  }, 'permanent deletion removes raw points')
  console.log('OK: trash hides entries immediately and permanent deletion removes them')

  // Each opt-in gates only its own space.
  await putPolicy(A, false, true)
  await search(A, jobs.a1ImgV1, 0, 10, 404)
  await pollRawPoints(ownerSession.user.id, 3, 'image opt-out purges image points')
  assert.ok((await search(A, jobs.a1FaceV1, 0, 10)).length >= 1, 'face search must survive image opt-out')
  await putPolicy(A, true, true)
  await pollSearch(A, jobs.a1ImgV1, 0, rows => rows.length === 4, 'image search restored after opt-in')
  console.log('OK: image and face opt-ins operate independently')

  const finalA = await pollSearch(A, jobs.a1ImgV1, 0, rows => rows.length === 4, 'setup final ranking')
  assertRanking(finalA, [
    { fileId: id.a2, score: 0.8 }, { fileId: id.del, score: 0.6 },
    { fileId: id.a3, score: 0 }, { fileId: id.a4, score: -1 },
  ], 'setup final ranking')
  await pollStatusPoints(A, 9, 'setup status points for primary owner')
  await pollRawPoints(ownerSession.user.id, 9, 'setup raw points for primary owner')
  await pollStatusPoints(B, 4, 'setup status points for second owner')
  await pollRawPoints(secondSession.user.id, 4, 'setup raw points for second owner')
  const settled = await status(A)
  assert.equal(settled.healthy, true)
  assert.equal(settled.failed, 0, 'invalid completion must not reach the indexer')
  assert.equal(settled.pending, 0, 'setup indexing must settle with no pending entries')
  console.log('OK: setup status and raw Qdrant counts match indexed fixture points')
}

async function offline() {
  await uploadAll(A, [filesA.off1])
  await uploadAll(B, [filesB.boff])
  const workersA = await makeWorker(A, 'image.embedding', 'v1')
  const faceWorkerA = await makeWorker(A, 'face.analysis', 'v1')
  const workerB = await makeWorker(B, 'image.embedding', 'v1')

  const a1 = await jobOf(A, filesA.a1, 'image.embedding', 'v1')
  await until(async () => {
    const body = await status(A, [200, 503]).then(value => value, () => null)
    return body === undefined || body?.healthy === false ? body || {} : null
  }, 'status reports Qdrant outage', 20_000)
  await search(A, a1.resultId, 0, 10, 503)
  const a1Face = await jobOf(A, filesA.a1, 'face.analysis', 'v1')
  await search(A, a1Face.resultId, 0, 10, 503)
  console.log('OK: status reports Qdrant outage and searches return 503 while MySQL remains authoritative')

  // Completion, enqueue and result deletion all keep working in MySQL.
  await runJob(A, workersA, filesA.off1, imgResult([0.28, 0.96, 0]))
  await runJob(A, faceWorkerA, filesA.off1, faceResult([[0.28, 0.96, 0]]))
  await runJob(B, workerB, filesB.boff, imgResult([0.8, 0.6, 0]))
  const a4 = await jobOf(A, filesA.a4, 'image.embedding', 'v1')
  assert.equal((await deleteResult(A, a4.jobId)).status, 'deleted')
  await search(A, a1.resultId, 0, 10, 503)
  const outage = await status(A)
  assert.equal(outage.pending, 2, 'two writes queued during outage')
  assert.equal(outage.cleanupPending, 1, 'one deletion awaits cleanup during outage')
  console.log('OK: jobs completed and a result deleted during the outage without Qdrant')
}

async function recover() {
  const a1 = await jobOf(A, filesA.a1, 'image.embedding', 'v1')
  const a1Face = await jobOf(A, filesA.a1, 'face.analysis', 'v1')
  const b1 = await jobOf(B, filesB.b1, 'image.embedding', 'v1')
  const off1 = await jobOf(A, filesA.off1, 'image.embedding', 'v1')
  const stale = await jobOf(A, filesA.stale, 'image.embedding', 'v1')

  const idRel = {
    a2: await fileByName(A, filesA.a2), a3: await fileByName(A, filesA.a3),
    del: await fileByName(A, filesA.del), off1: await fileByName(A, filesA.off1),
    b2: await fileByName(B, filesB.b2), boff: await fileByName(B, filesB.boff),
  }
  const ranked = await pollSearch(A, a1.resultId, 0, rows =>
    rows.length === 4 && hasMatch(rows, idRel.off1, 0) && !rows.some(m => m.fileId === stale.fileId),
    'recover catchup for outage completions', 90_000)
  assertRanking(ranked, [
    { fileId: idRel.a2, score: 0.8 }, { fileId: idRel.del, score: 0.6 },
    { fileId: idRel.off1, score: 0.28 }, { fileId: idRel.a3, score: 0 },
  ], 'recover ranking')
  const faces = await pollSearch(A, a1Face.resultId, 0,
    rows => hasMatch(rows, idRel.off1, 0), 'recover face catchup')
  assert.ok(!faces.some(m => m.resultId === a1Face.resultId && m.slot === 0))
  const a2Face = await jobOf(A, filesA.a2, 'face.analysis', 'v1')
  assert.ok(near(matchFor(faces, await fileByName(A, filesA.a2), 0).score, 0.28))
  assert.equal(matchFor(faces, await fileByName(A, filesA.a2), 1), undefined)

  const bRanked = await pollSearch(B, b1.resultId, 0, rows => rows.length === 2, 'second owner recover ranking')
  assertRanking(bRanked, [
    { fileId: idRel.b2, score: 0.96 }, { fileId: idRel.boff, score: 0.8 },
  ], 'second owner recover ranking')

  await pollStatusPoints(A, 10, 'recover status points for primary owner')
  await pollStatusPoints(B, 5, 'recover status points for second owner')
  const rawA = await pollRawPoints(ownerSession.user.id, 10, 'recover raw points for primary owner')
  assert.ok(rawA.byResult.get(off1.resultId) === 1, 'outage image point must appear exactly once')
  assert.equal(rawA.byResult.get(a2Face.resultId), 1, 'shrunk face result must stay at one point after recovery')
  const a4 = await jobOf(A, filesA.a4, 'image.embedding', 'v1')
  assert.ok(!a4.resultId && !rawA.fileIds.has(a4.fileId), 'result deleted during outage reappeared after recovery')
  await pollRawPoints(secondSession.user.id, 5, 'recover raw points for second owner')
  await until(async () => {
    const settled = await status(A)
    return settled.pending === 0 && settled.cleanupPending === 0
  }, 'recovery drains both indexing and cleanup work')
  console.log('OK: recovery catches up outage completions and deletions exactly once')
}

async function rebuilt() {
  const a1 = await jobOf(A, filesA.a1, 'image.embedding', 'v1')
  const a1Face = await jobOf(A, filesA.a1, 'face.analysis', 'v1')
  const b1 = await jobOf(B, filesB.b1, 'image.embedding', 'v1')
  const a5 = await jobOf(A, filesA.a5, 'image.embedding', 'v1')
  const a4 = await jobOf(A, filesA.a4, 'image.embedding', 'v1')
  const stale = await jobOf(A, filesA.stale, 'image.embedding', 'v1')

  const idRel = {
    a2: await fileByName(A, filesA.a2), a3: await fileByName(A, filesA.a3),
    del: await fileByName(A, filesA.del), off1: await fileByName(A, filesA.off1),
    b2: await fileByName(B, filesB.b2), boff: await fileByName(B, filesB.boff),
  }
  const ranked = await pollSearch(A, a1.resultId, 0, rows => rows.length === 4,
    'full rebuild from MySQL', 60_000)
  assertRanking(ranked, [
    { fileId: idRel.a2, score: 0.8 }, { fileId: idRel.del, score: 0.6 },
    { fileId: idRel.off1, score: 0.28 }, { fileId: idRel.a3, score: 0 },
  ], 'rebuilt ranking')
  assert.ok(!ranked.some(m => [a4.fileId, stale.fileId].includes(m.fileId)), 'deleted results reappeared after rebuild')
  const faces = await pollSearch(A, a1Face.resultId, 0, rows => hasMatch(rows, idRel.off1, 0), 'rebuilt face index')
  assert.ok(!faces.some(m => m.resultId === a1Face.resultId && m.slot === 0))
  const bRanked = await pollSearch(B, b1.resultId, 0, rows => rows.length === 2, 'rebuilt second owner ranking')
  assertRanking(bRanked, [
    { fileId: idRel.b2, score: 0.96 }, { fileId: idRel.boff, score: 0.8 },
  ], 'rebuilt second owner ranking')

  await pollStatusPoints(A, 10, 'rebuilt status points for primary owner', 60_000)
  await pollStatusPoints(B, 5, 'rebuilt status points for second owner', 60_000)
  const rawA = await pollRawPoints(ownerSession.user.id, 10, 'rebuilt raw points for primary owner', 60_000)
  assert.ok(!a5.resultId && !rawA.fileIds.has(a5.fileId), 'invalid vector appeared during rebuild')
  await pollRawPoints(secondSession.user.id, 5, 'rebuilt raw points for second owner', 60_000)
  await search(A, a5.jobId, 0, 10, 404)
  assert.equal((await status(A)).healthy, true)
  console.log('OK: index rebuilt entirely from MySQL results with deletions and invalid vectors excluded')
}

if (stage === 'people') {
  const { peopleSmoke } = await import('./people-smoke.mjs')
  await peopleSmoke({ A, B, call, until, makeWorker, runJob, upload, jobOf, deleteResult, putPolicy, pollSearch })
} else if (stage.startsWith('people-')) {
  const { peopleProfiles } = await import('./people-profiles.mjs')
  if (stage === 'people-profiles') await ensureSecondBucket()
  await peopleProfiles({ stage, A, B, call, until, makeWorker, runJob, upload, jobOf, disableAutomation, putPolicy, pollSearch, search,
    ownerIndex: (other = false) => ownerIndex(other ? secondSession.user.id : ownerSession.user.id) })
} else if (stage === 'setup') await setup()
else if (stage === 'offline') await offline()
else if (stage === 'recover') await recover()
else await rebuilt()
