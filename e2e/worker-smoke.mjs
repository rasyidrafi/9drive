import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'

const origin = 'http://frontend/api'
// Run only on the disposable internal Compose network, through nginx like a
// remote classifier. Never print response bodies, worker IDs or tokens.
async function call(path, token, data, expected = 200, lease, method) {
  const response = await fetch(`${origin}${path}`, {
    method: method ?? (data === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(lease && { 'X-Lease-Token': lease }),
      ...(data && { 'Content-Type': 'application/json' }),
    },
    body: data && JSON.stringify(data),
  })
  assert.ok([expected].flat().includes(response.status), `${path.split('/').at(-1)}: unexpected HTTP ${response.status}`)
  if (path.startsWith('/worker') || path.startsWith('/system/ai')) assert.match(response.headers.get('cache-control') || '', /no-store/)
  if (response.status >= 400 || response.status === 204) return
  if (path.endsWith('/input')) {
    if (response.headers.get('content-type')?.split(';')[0] === 'application/json') {
      const raw = Buffer.from(await response.arrayBuffer())
      assert.ok(raw.length <= 12 * 1024 * 1024)
      const payload = JSON.parse(raw.toString())
      assert.deepEqual(Object.keys(payload), ['frames'])
      assert.ok(Array.isArray(payload.frames) && payload.frames.length >= 2 && payload.frames.length <= 4)
      return payload.frames.map(encoded => {
        const frame = Buffer.from(encoded, 'base64')
        assert.equal(frame.toString('base64'), encoded)
        assert.ok(frame.length <= 2 * 1024 * 1024)
        assert.equal(frame.toString('ascii', 0, 4), 'RIFF')
        assert.equal(frame.toString('ascii', 8, 12), 'WEBP')
        return frame
      })
    }
    assert.equal(response.headers.get('content-type'), 'image/webp')
    const body = Buffer.from(await response.arrayBuffer())
    assert.ok(body.length <= 2 * 1024 * 1024)
    assert.equal(body.toString('ascii', 8, 12), 'WEBP')
    assert.ok(!body.includes('EXIF') && !body.includes('XMP '))
    return body
  }
  return response.json()
}
const stage = process.argv[2]
if (stage === 'visual') {
  const { accessToken } = await call('/auth/register', null, { email: 'owner@example.invalid', name: 'Test', password: process.env.FIXTURE_PASSWORD }, 201)
  const bucket = `visual-${crypto.randomUUID()}`
  assert.ok((await fetch(`http://s3:5000/${bucket}`, { method: 'PUT' })).ok)
  await call('/connected-accounts/s3', accessToken, {
    name: 'Visual fixtures', endpoint: 'http://s3:5000', bucket, region: 'us-east-1', forcePathStyle: true,
    accessKeyId: 'test', secretAccessKey: 'test',
  }, 201)
}
const { accessToken: admin } = await call('/auth/login', null, { email: 'owner@example.invalid', password: process.env.FIXTURE_PASSWORD })
const manage = (path, ...args) => call(`/system/ai${path}`, admin, ...args)
const work = (path, ...args) => call(`/worker/v1${path}`, ...args)
const profile = { task: 'image.classification', modelId: 'example/palette', modelRevision: 'v1' }
const create = (name, grants) => manage('/workers', {
  name, grants, maxConcurrency: 1, ...(grants.some(g => g.task === 'face.analysis') && { faceConsent: true }),
}, 201)
async function onboard(name, grantOrGrants) {
  const grants = [grantOrGrants].flat()
  const { worker, enrollmentToken } = await create(name, grants)
  const payload = { enrollmentToken, protocolVersion: 1, grants }
  const { credential } = await work('/register', null, payload, 201)
  await work('/register', null, payload, 401)
  const { accessToken } = await work('/session', credential, {})
  await work('/heartbeat', accessToken, {})
  await call('/system/ai/jobs', accessToken, undefined, 401)
  return { worker, credential, token: accessToken }
}
const claim = async token => (await work('/jobs/claim', token, { waitSeconds: 0 })).job
// Model-agnostic tasks queue by owner+task with ''/''; the claiming
// worker's concrete grant is bound as the execution profile on claim.
// Embedding and face analysis stay exact (never blanked, never shared).
const agnosticTasks = ['image.classification', 'image.object_detection', 'image.ocr', 'image.caption']
const isAgnostic = task => agnosticTasks.includes(task)
// Queued agnostic summary must be blank; after claim/completion the public
// API reports the executed (claiming worker's) concrete model, never the
// '' queue key. Exact tasks always report their queue/execution model.
function assertQueued(job, task) {
  assert.equal(job.task, task)
  if (isAgnostic(task)) {
    assert.equal(job.modelId, '', `${task} queued job must carry blank modelId`)
    assert.equal(job.modelRevision, '', `${task} queued job must carry blank modelRevision`)
  }
}
function assertExecuted(job, grant) {
  assert.equal(job.task, grant.task)
  assert.equal(job.modelId, grant.modelId, `${grant.task} executed modelId`)
  assert.equal(job.modelRevision, grant.modelRevision, `${grant.task} executed modelRevision`)
}
const tasks = ['image.classification', 'image.embedding', 'face.analysis', 'image.object_detection', 'image.ocr', 'image.caption']
const grants = tasks.map((task, index) => ({ task, modelId: `fixture/multi-${index}`, modelRevision: `v${index}` }))
grants.push({ ...grants[1], modelId: 'fixture/multi-alt', modelRevision: 'v7' })

const autoGrants = tasks.map((task, i) => ({ task, modelId: `fixture/auto-${i}`, modelRevision: `auto-v${i}` }))
const originalWidth = 1800
const originalHeight = 1200
const marker = 'automation-private-source-metadata'

function fixturePng() {
  const pngChunk = (type, bytes) => {
    const chunk = Buffer.alloc(12 + bytes.length)
    chunk.writeUInt32BE(bytes.length)
    chunk.write(type, 4)
    bytes.copy(chunk, 8)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    return chunk
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(originalWidth)
  header.writeUInt32BE(originalHeight, 4)
  header[8] = 8 // 8-bit grayscale, non-interlaced
  const pixels = Buffer.alloc((originalWidth + 1) * originalHeight, 75)
  for (let y = 0; y < originalHeight; y++) pixels[y * (originalWidth + 1)] = 0 // no row filter
  const exifOrientation = Buffer.from('49492a0008000000010012010300010000000100000000000000', 'hex')
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('eXIf', exifOrientation), pngChunk('tEXt', Buffer.from(`Comment\0${marker}`)),
    pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function webpDimensions(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length)
  assert.ok(!bytes.includes(marker))
  let dimensions
  for (let offset = 12; offset < bytes.length;) {
    const type = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    assert.ok(start + size <= bytes.length)
    assert.ok(!['EXIF', 'XMP ', 'ICCP'].includes(type), 'worker preview retained source metadata')
    if (type === 'VP8X') {
      dimensions = [bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1]
    } else if (type === 'VP8 ' && !dimensions) {
      assert.equal(bytes.readUIntLE(start + 3, 3), 0x2a019d)
      dimensions = [bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff]
    } else if (type === 'VP8L' && !dimensions) {
      assert.equal(bytes[start], 0x2f)
      const bits = bytes.readUInt32LE(start + 1)
      dimensions = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
    offset = start + size + (size % 2)
  }
  return dimensions
}

async function uploadFixture(fileName, bytes, mimeType = 'image/png') {
  const { sessionId } = await call('/uploads/resumable/init', admin, { fileName, mimeType, sizeBytes: String(bytes.length) }, 201)
  const response = await fetch(`${origin}/uploads/resumable/chunk/${sessionId}`, {
    method: 'PUT', headers: {
      Authorization: `Bearer ${admin}`, 'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`,
    }, body: bytes,
  })
  assert.equal(response.status, 201, 'fixture upload failed')
  const { status, file } = await response.json()
  assert.equal(status, 'completed')
  await checkOriginal(file.id, bytes)
  return file.id
}

async function checkOriginal(fileId, bytes) {
  const download = await fetch(`${origin}/files/${fileId}/download`, { headers: { Authorization: `Bearer ${admin}` } })
  assert.equal(download.status, 200)
  assert.ok(bytes.equals(Buffer.from(await download.arrayBuffer())), 'original bytes changed')
}

async function fileTasks(fileId) {
  const summary = (await manage(`/files/${fileId}/tasks`)).tasks
  assert.deepEqual(summary.map(row => row.task).sort(), [...tasks].sort())
  return Object.fromEntries(summary.map(row => [row.task, row]))
}

async function waitForQueued(fileId, expectedTasks) {
  const deadline = Date.now() + 15_000
  do {
    const summary = await fileTasks(fileId)
    for (const row of Object.values(summary)) {
      if (!expectedTasks.includes(row.task)) {
        assert.equal(row.status, 'not_started', row.task)
        assert.equal(row.jobs.length, 0, row.task)
      }
    }
    if (expectedTasks.every(task => summary[task].status === 'queued')) return summary
    await delay(200)
  } while (Date.now() < deadline)
  assert.fail('eligible tasks were not queued after upload')
}

const synthetic = {
  'image.classification': { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] },
  'image.embedding': { vector: Array.from({ length: 1536 }, (_, i) => 1 / (i + 1)) },
  'face.analysis': { faces: Array.from({ length: 8 }, (_, j) => ({
    frameIndex: 0, box: [0.1, 0.2, 0.5, 0.7], score: 0.9, vector: Array.from({ length: 512 }, (_, i) => 1 / (i + j + 1)),
  })) },
  'image.object_detection': { objects: [{ frameIndex: 0, label: 'fixture', box: [0, 0.1, 1, 0.8], score: 0.7 }] },
  'image.ocr': { text: 'synthetic', lines: [{ frameIndex: 0, text: 'synthetic', box: [0, 0, 1, 1], score: 0.9 }] },
  'image.caption': { caption: 'Synthetic preview' },
}

async function uploadAutomation() {
  const png = fixturePng()
  const worker = await onboard('Automatic image tasks', autoGrants)
  const token = worker.token
  const putPolicy = async (consent, faceConsent, enabled) => {
    // Agnostic tasks are stored/sent ''/'' even when a legacy concrete
    // model is supplied; exact tasks keep their pinned pair.
    const policy = {
      consent, faceConsent, videoFaceConsent: false, tasks: autoGrants.map(grant => {
        const on = enabled.includes(grant.task)
        return on && !isAgnostic(grant.task)
          ? { ...grant, enabled: true }
          : { task: grant.task, enabled: on, modelId: '', modelRevision: '' }
      }),
    }
    await manage('/policy', policy, 200, undefined, 'PUT')
    const current = await manage('/policy')
    assert.equal(current.consent, consent)
    assert.equal(current.faceConsent, faceConsent)
    assert.equal(current.videoFaceConsent, false)
    assert.equal(current.videoFaceEnabled, false)
    const sort = rows => [...rows].sort((a, b) => a.task.localeCompare(b.task))
    assert.deepEqual(sort(current.tasks), sort(policy.tasks))
  }

  // Manual face enrollment above must not grant standing consent to process uploads.
  const defaultPolicy = await manage('/policy')
  assert.equal(defaultPolicy.consent, false)
  assert.equal(defaultPolicy.faceConsent, false)
  assert.equal(defaultPolicy.videoFaceConsent, false)
  assert.equal(defaultPolicy.videoFaceEnabled, false)
  await manage('/policy', { consent: false, faceConsent: false, tasks: defaultPolicy.tasks }, 400, undefined, 'PUT')
  await putPolicy(false, true, tasks)
  const noConsent = await uploadFixture('automation-no-consent.png', png)
  await waitForQueued(noConsent, [])
  assert.equal(await claim(token), null)

  const classification = tasks[0]
  await putPolicy(true, false, [classification, 'face.analysis'])
  const partial = await uploadFixture('automation-selective.png', png)
  const [{ id: lifecycleId }] = (await waitForQueued(partial, [classification]))[classification].jobs
  const lifecyclePath = `/jobs/${lifecycleId}`
  const readLifecycle = async status => {
    const row = (await fileTasks(partial))[classification]
    assert.equal(row.status, status)
    assert.equal(row.jobs.length, 1, 'lifecycle must not duplicate the model job')
    const [job] = row.jobs
    assert.ok(job.id === lifecycleId)
    assert.equal(job.status, status)
    return job
  }
  // Automatic classification queues blank; same file+task re-enqueue dedupes.
  assertQueued((await fileTasks(partial))[classification].jobs[0], classification)
  assert.equal((await manage('/jobs', { grant: { task: classification }, fileIds: [partial] }, 202)).queued, 0,
    'task-only manual enqueue must dedupe onto the automatic file+task row')
  const action = (name, data = {}, expected = 200) => manage(`${lifecyclePath}/${name}`, data, expected)
  const deleteResult = (expected = 200) => manage(`${lifecyclePath}/result`, undefined, expected, undefined, 'DELETE')
  await action('reprocess', { consent: true }, 409)
  await deleteResult(409)
  assert.equal((await action('cancel')).status, 'cancelled')
  await readLifecycle('cancelled')
  assert.equal(await claim(token), null)
  await action('reprocess', {}, 400)
  assert.equal((await action('reprocess', { consent: true })).queued, 1)
  assertQueued(await readLifecycle('queued'), classification)
  const complete = (job, access = token) => work(`/jobs/${job.id}/complete`, access,
    { schemaVersion: 1, result: synthetic[job.task] }, 200, job.leaseToken)
  const first = await claim(token)
  assert.ok(first?.id === lifecycleId)
  assertExecuted(first, autoGrants[0])
  assertExecuted(await fileTasks(partial).then(rows => rows[classification].jobs[0]),
    autoGrants.find(g => g.task === classification))
  await action('cancel', {}, 409)
  await complete(first)
  assertExecuted(await readLifecycle('completed'), autoGrants.find(g => g.task === classification))
  assert.deepEqual((await manage(lifecyclePath)).job.result, synthetic[classification])
  assert.equal((await action('reprocess', { consent: true })).queued, 1)
  assertQueued(await readLifecycle('queued'), classification)
  assert.equal((await manage(lifecyclePath)).job.result, null)
  const second = await claim(token)
  assert.ok(second?.id === lifecycleId)
  await work(`${lifecyclePath}/input`, token, undefined, [404, 409], first.leaseToken)
  await complete(second)
  assert.equal((await deleteResult()).status, 'deleted')
  assertExecuted(await readLifecycle('deleted'), autoGrants.find(g => g.task === classification))
  assert.equal((await manage(lifecyclePath)).job.result, null)
  await checkOriginal(partial, png)

  // Two distinct frames, with only automatic classification eligible.
  const gif = Buffer.from('R0lGODlhAQABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFHgAAACwAAAAAAQABAAACAkwBACH5BAVGAAAALAAAAAABAAEAgExpcQAA/wICTAEAOw==', 'base64')
  const animation = await uploadFixture('automation-animation.gif', gif, 'image/gif')
  const animatedRows = await waitForQueued(animation, [classification])
  const animatedJob = await claim(token)
  assert.equal(animatedJob.id, animatedRows[classification].jobs[0].id)
  assert.deepEqual(animatedJob.input, { type: 'image', rendition: 'preview-384', mimeType: 'image/webp' })
  const frames = await work(`/jobs/${animatedJob.id}/input`, token, undefined, 200, animatedJob.leaseToken)
  assert.ok(Array.isArray(frames))
  assert.equal(frames.length, 2)
  assert.notDeepEqual(frames[0], frames[1])
  await complete(animatedJob)
  const animatedDetail = (await manage(`/jobs/${animatedJob.id}`)).job
  assert.equal(animatedDetail.isVideo, false)
  assert.deepEqual(animatedDetail.result, synthetic[classification])

  // Turn on all tasks before uploading; there must be six independent queued
  // jobs even though no worker has claimed anything and no classification exists.
  await putPolicy(true, true, tasks)
  await manage(`/workers/${worker.worker.id}`, { status: 'paused' }, 200, undefined, 'PATCH')
  const all = await uploadFixture('automation-all-tasks.png', png)
  const nonImage = await uploadFixture('automation-not-image.bin', Buffer.from('synthetic non-image'), 'application/octet-stream')
  const queued = await waitForQueued(all, tasks)
  await manage(`/workers/${worker.worker.id}`, { status: 'active' }, 200, undefined, 'PATCH')
  const { accessToken } = await work('/session', worker.credential, {})
  // Cross-stage interference check: a worker whose classification model
  // differs must still claim the agnostic classification job (owner+task),
  // binding its own concrete grant as the execution profile. It must NOT
  // collect the exact embedding/face jobs queued for other models.
  const wrong = await onboard('Alternate classifier', { ...autoGrants[0], modelId: 'fixture/alt-classifier', modelRevision: 'wrong' })
  const stolen = await claim(wrong.token)
  assert.ok(stolen && stolen.task === classification && stolen.id === queued[classification].jobs[0].id,
    'alternate-model classification worker must claim the blank classification job')
  assertExecuted(stolen, wrong.worker.grants[0])
  assert.equal((await complete(stolen, wrong.token)).status, 'completed')
  assertExecuted((await fileTasks(all))[classification].jobs[0], wrong.worker.grants[0])
  const remaining = new Set(tasks.filter(task => task !== classification))
  for (let i = 0; i < tasks.length - 1; i++) {
    const job = await claim(accessToken)
    assert.ok(job && remaining.delete(job.task), 'expected one lease for each remaining automatic task')
    const grant = autoGrants.find(g => g.task === job.task)
    const row = queued[job.task]
    assert.equal(row.jobs.length, 1)
    const [summary] = row.jobs
    assert.ok(summary.id === job.id && summary.fileId === all)
    // Queued summary (captured while the worker was paused) is blank for
    // agnostic tasks and concrete for exact tasks; the lease always
    // reports the claiming worker's concrete grant.
    assertQueued(summary, job.task)
    assertExecuted(job, grant)
    if (!isAgnostic(job.task)) {
      assert.equal(summary.modelId, grant.modelId)
      assert.equal(summary.modelRevision, grant.modelRevision)
    }
    const edge = ['image.ocr', 'face.analysis'].includes(job.task) ? 1536 : 384
    assert.deepEqual(job.input, { type: 'image', rendition: `preview-${edge}`, mimeType: 'image/webp' })
    const path = `/jobs/${job.id}`
    await work(`${path}/input`, wrong.token, undefined, [404, 409], job.leaseToken)
    const spatial = synthetic[job.task]
    const regions = spatial.faces ?? spatial.objects ?? spatial.lines
    const reject = result => work(`${path}/complete`, accessToken, { schemaVersion: 1, result }, 400, job.leaseToken)
    if (regions) await reject(spatial) // No input bound on this lease yet.
    const bytes = await work(`${path}/input`, accessToken, undefined, 200, job.leaseToken)
    assert.deepEqual(webpDimensions(bytes), [edge, edge * originalHeight / originalWidth], job.task)
    if (regions) {
      const invalid = structuredClone(spatial)
      const [region] = invalid.faces ?? invalid.objects ?? invalid.lines
      delete region.frameIndex
      await reject(invalid)
      region.frameIndex = 1 // In range globally, but not for this single frame.
      await reject(invalid)
    }
    await complete(job, accessToken)
    await work(`${path}/input`, accessToken, undefined, [404, 409], job.leaseToken)
  }
  assert.equal(await claim(accessToken), null)
  const finished = await fileTasks(all)
  for (const task of tasks) {
    const row = finished[task]
    assert.equal(row.status, 'completed', task)
    assert.equal(row.jobs.length, 1, task)
    assert.equal(row.jobs[0].status, 'completed', task)
    assert.ok(!Object.hasOwn(row.jobs[0], 'result'), 'task summary exposed result data')
    const { job } = await manage(`/jobs/${row.jobs[0].id}`)
    assert.equal(job.isVideo, false)
    assert.deepEqual(job.result, task === classification ? synthetic[task] : null)
    // Completed rows report the executor: alternate worker for classification,
    // the auto worker for everything else (exact tasks included).
    assertExecuted(job, task === classification ? wrong.worker.grants[0] : autoGrants.find(g => g.task === task))
  }
  const faceId = finished['face.analysis'].jobs[0].id
  const faceReprocess = `/jobs/${faceId}/reprocess`
  await manage(faceReprocess, { consent: true }, 400)
  await waitForQueued(noConsent, [])
  await manage(`/files/${nonImage}/tasks`, undefined, 404)
  const selective = await fileTasks(partial)
  for (const task of tasks.slice(1)) {
    assert.equal(selective[task].status, 'not_started', task)
    assert.equal(selective[task].jobs.length, 0, task)
  }
  await putPolicy(false, false, [])
  console.log('OK: uploads respect automatic task policy; six scoped previews and synthetic results; cancel, reprocess and delete preserve the original')
}

if (stage === 'visual') {
  const { execFileSync } = await import('node:child_process')
  const sharp = (await import('sharp')).default
  const pixels = Buffer.concat([35, 110, 195].map(level => Buffer.alloc(64 * 64 * 3, level)))
  const animation = await sharp(pixels, { raw: { width: 64, height: 192, channels: 3, pageHeight: 64 } })
    .webp({ lossless: true, delay: [100, 100, 100] }).toBuffer()
  const video = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=512x288:r=8:d=4',
    '-c:v', 'mpeg4', '-q:v', '10', '-g', '4', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const animationId = await uploadFixture('animation.webp', animation, 'image/webp')
  const videoId = await uploadFixture('video.mp4', video, 'video/mp4')
  const { worker, token } = await onboard('Visual fixture', grants)
  assert.equal((await manage('/policy')).videoFaceEnabled, true)
  for (const grant of grants.slice(0, 6)) {
    const face = grant.task === 'face.analysis'
    const target = { workerId: worker.id, grant, ...(face && { faceConsent: true }) }
    await manage('/jobs', { ...target, fileIds: [videoId] }, 400)
    for (const fileId of face ? [animationId, videoId] : [animationId]) {
      const isVideo = fileId === videoId
      const queued = await manage('/jobs', { ...target, fileIds: [fileId], ...(isVideo && { videoFaceConsent: true }) }, 202)
      assert.equal(queued.queued, 1)
      const job = await claim(token)
      assert.equal(job.task, grant.task)
      const path = `/jobs/${job.id}`
      const input = () => work(`${path}/input`, token, undefined, 200, job.leaseToken)
      const frames = await input()
      assert.deepEqual(frames, await input(), 'same lease must receive the same frame sequence')
      if (grant.task === 'image.caption') assert.ok(Buffer.isBuffer(frames))
      else assert.equal(frames.length, isVideo ? 4 : 3)
      if (isVideo) assert.deepEqual(webpDimensions(frames[0]), [512, 288])
      const result = structuredClone(synthetic[grant.task])
      const region = (result.faces ?? result.objects ?? result.lines)?.[0]
      if (region) {
        region.frameIndex = frames.length
        await work(`${path}/complete`, token, { schemaVersion: 1, result }, 400, job.leaseToken)
        region.frameIndex = frames.length - 1
      }
      await work(`${path}/complete`, token, { schemaVersion: 1, result }, 200, job.leaseToken)
      const detail = (await manage(path)).job
      assert.equal(detail.isVideo, isVideo)
      assert.equal(detail.status, 'completed')
    }
  }
  assert.equal(await claim(token), null)
  assert.deepEqual((await manage(`/files/${videoId}/tasks`)).tasks.map(t => t.task), ['face.analysis'])
  console.log('OK: animated WebP all tasks, opt-in video faces only, frame binding and spatial validation')
} else if (stage === 'vector-enable') {
  await manage('/vector/policy', { image: true, face: true }, 200, undefined, 'PUT')
} else if (stage === 'vector-real') {
  for (let i = 0; i < 60; i++) {
    const status = await manage('/vector/status')
    if (status.healthy && status.points === 4 && !status.pending && !status.failed) break
    assert.ok(i < 59, 'expected four indexed real-model points')
    await delay(500)
  }
  const { jobs } = await manage('/jobs')
  for (const task of ['image.embedding', 'face.analysis']) {
    // Embedding/face stay exact: executed model must match the pinned space.
    const pair = jobs.filter(j => j.task === task && j.status === 'completed' && /^(xenova|opencv-zoo)\//.test(j.modelId))
    assert.equal(pair.length, 2)
    const { matches } = await manage('/vector/search', { jobId: pair[0].id, slot: 0, limit: 5 })
    assert.equal(matches.length, 1)
    assert.ok(matches[0].jobId === pair[1].id && matches[0].fileId === pair[1].fileId && matches[0].slot === 0)
    assert.ok(matches[0].score > 0.999 && matches[0].score <= 1.00001)
  }
  console.log('OK: real CLIP and SFace results indexed from existing and new jobs; duplicate fixtures ranked first')
} else if (stage === 'real' || stage === 'real-copy') {
  // Only public test fixtures enter this disposable stack. Pass a one-time
  // enrollment token, never the owner session, to the external SDK process.
  const profiles = JSON.parse(process.env.NINE_DRIVE_GRANTS)
  assert.deepEqual(profiles.map(p => p.task).sort(), [...tasks].sort())
  const kind = process.env.REAL_FIXTURE
  const selected = {
    cat: stage === 'real-copy' ? ['image.embedding'] : ['image.classification', 'image.embedding', 'image.object_detection', 'image.caption'],
    face: ['face.analysis'], text: ['image.ocr'],
  }[kind]
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  await manage('/policy', {
    consent: true, faceConsent: kind === 'face', videoFaceConsent: false,
    // Agnostic tasks carry no model in policy; the external worker binds
    // its concrete profile from NINE_DRIVE_GRANTS at registration/claim.
    tasks: profiles.map(p => isAgnostic(p.task)
      ? { task: p.task, enabled: selected.includes(p.task), modelId: '', modelRevision: '' }
      : { ...p, enabled: selected.includes(p.task) }),
  }, 200, undefined, 'PUT')
  const file = await uploadFixture(`real-${kind}${stage === 'real-copy' ? '-copy' : ''}.webp`, Buffer.concat(chunks), 'image/webp')
  await waitForQueued(file, selected)
  if (kind === 'cat' && stage === 'real') process.stdout.write((await create('External CPU fixture', profiles)).enrollmentToken)
} else if (stage === 'grants') {
  process.stdout.write(JSON.stringify(grants))
} else if (stage === 'multi') {
  const config = { name: 'Six tasks', maxConcurrency: 1, grants }
  await manage('/workers', config, 400)
  await manage('/workers', { name: 'Missing grants', maxConcurrency: 1, modelId: 'fixture', modelRevision: 'v1' }, 400)
  const { worker, enrollmentToken } = await create(config.name, grants)
  const registration = { enrollmentToken, protocolVersion: 1 }
  await work('/register', null, { ...registration, grants: grants.slice(1) }, 400)
  await work('/register', null, { ...registration, grants: [...grants.slice(1), { ...grants[0], modelRevision: 'V0' }] }, 400)
  // Each stage needs a distinct file, not a different classifier, to get
  // a fresh classification job. Reserve the green fixture for backfill.
  const fileIds = [await uploadFixture('multi.png', fixturePng())]
  const enqueue = { workerId: worker.id, fileIds }
  await manage('/jobs', enqueue, 400)
  await manage('/jobs', { ...enqueue, grant: grants[2] }, 400)
  await manage('/backfill', { workerId: worker.id, grant: grants[2] }, 400)
  // Exact tasks still require workerId+grant and face consent (above);
  // agnostic tasks accept task-only grant:{task} with no workerId, and
  // the legacy explicit form is validated then canonicalized to ''/''.
  for (const grant of grants) {
    const explicit = { ...enqueue, grant, ...(grant.task === 'face.analysis' && { faceConsent: true }) }
    const body = isAgnostic(grant.task) ? { grant: { task: grant.task }, fileIds } : explicit
    assert.equal((await manage('/jobs', body, 202)).queued, 1, grant.task)
    assert.equal((await manage('/jobs', explicit, 202)).queued, 0, grant.task)
  }
  // Exact tasks reject the task-only form (no workerId, no exact profile).
  await manage('/jobs', { grant: { task: 'image.embedding' }, fileIds }, 400)
  await manage('/jobs', { grant: { task: 'face.analysis' }, fileIds }, 400)
  await manage('/backfill', { grant: { task: 'image.embedding' } }, 400)
  // Cross-pairings: embedding crossed triple stays rejected everywhere;
  // a crossed agnostic triple is rejected only on the legacy explicit
  // path (worker+grant validated exactly) while task-only queueing by
  // owner+task remains available. Each field exists; no triple does.
  const crossed = [{ ...grants[1], modelRevision: 'v7' }, { ...grants[0], task: 'image.caption' }]
  for (const grant of crossed) {
    await manage('/jobs', { ...enqueue, grant }, 400)
    const wrong = await onboard('Cross-pair', grant)
    if (!isAgnostic(grant.task)) assert.equal(await claim(wrong.token), null)
    assert.equal((await manage('/jobs', { ...enqueue, grant, workerId: wrong.worker.id }, 202)).queued,
      isAgnostic(grant.task) ? 0 : 1)
  }
  assert.equal((await manage(`/jobs?workerId=${worker.id}`)).counts.queued, grants.length)
  process.stdout.write(enrollmentToken + '\n')
} else if (stage === 'multi-verify') {
  const { jobs } = await manage('/jobs')
  const completed = jobs.filter(job => job.status === 'completed')
  assert.equal(completed.filter(job => job.modelId.startsWith('fixture/multi-')).length, grants.length)
  for (const grant of grants) {
    const job = completed.find(candidate => Object.entries(grant).every(([key, value]) => candidate[key] === value))
    assert.ok(job, grant.task)
    if (job.task !== 'image.classification') {
      assert.ok(job.result === null)
      assert.ok((await manage(`/jobs/${job.id}`)).job.result === null)
    }
  }
  assert.ok(jobs.some(job => job.status === 'queued' && job.task === 'image.embedding'
    && job.modelId === grants[1].modelId && job.modelRevision === 'v7'))
  console.log('OK: one Python credential pulled all six tasks over TLS; agnostic jobs bind the executing model, exact embedding/face stay profile-bound')
} else if (stage === 'enroll') {
  const { enrollmentToken } = await create('External Python classifier', [profile])
  process.stdout.write(enrollmentToken + '\n')
} else if (stage === 'verify') {
  const { jobs } = await manage('/jobs')
  // Classification is model-agnostic at queue time; the completed row
  // reports the executing (palette) worker's concrete model.
  const job = jobs.find(j => j.task === profile.task && j.modelId === profile.modelId)
  assert.equal(job.status, 'completed')
  assert.equal(job.attempt, 2)
  assert.deepEqual(job.result, { taxonomyVersion: 1, labels: [
    { label: 'plant', score: 1, children: [{ label: 'foliage and grass', score: 1 }] },
  ] })
  console.log('OK: external Python classifier recovered a lost lease without Redis and identified the green preview')
} else if (stage === 'automation') {
  await uploadAutomation()
} else {
  const model = { ...profile, modelId: 'fixture/A' }
  const a = await onboard('Worker A', model)
  const b = await onboard('Worker B', model)
  const enqueue = { fileIds: [await uploadFixture('protocol.png', fixturePng())], workerId: a.worker.id, grant: model }
  assert.equal((await manage('/jobs', enqueue, 202)).queued, 1)
  assert.equal((await manage('/jobs', enqueue, 202)).queued, 0)
  // Legacy explicit queue is blank for classification; the alternate-model
  // claim is covered deterministically in uploadAutomation(), not raced here.
  const queuedClassification = (await manage('/jobs?workerId=' + a.worker.id)).jobs
    .find(j => j.task === model.task && j.fileId === enqueue.fileIds[0])
  assertQueued(queuedClassification, model.task)
  const jobs = await Promise.all([claim(a.token), claim(a.token), claim(b.token)])
  assert.equal(jobs.filter(Boolean).length, 1)
  const first = jobs.find(Boolean)
  assertExecuted(first, model)
  const [winner, other] = jobs[2] ? [b, a] : [a, b]
  const path = `/jobs/${first.id}`
  await work(`${path}/input`, other.token, undefined, [404, 409], first.leaseToken)
  await work(`${path}/input`, winner.token, undefined, [404, 409], 'wrong')
  await work(`${path}/input`, winner.token, undefined, 200, first.leaseToken)
  await work(`${path}/renew`, winner.token, {}, 200, first.leaseToken)
  await manage(`/workers/${winner.worker.id}`, { status: 'paused' }, 200, undefined, 'PATCH')
  await work('/heartbeat', winner.token, {}, 401)
  const second = await claim(other.token)
  assert.equal(second.id, first.id)
  assert.equal(second.attempt, 2)
  const completed = { schemaVersion: 1, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.9 }] } }
  await work(`${path}/complete`, other.token, completed, [404, 409], first.leaseToken)
  await work(`${path}/complete`, other.token, { ...completed, raw: 'no' }, 400, second.leaseToken)
  await work(`${path}/complete`, other.token, { schemaVersion: 1, result: { caption: 'wrong task' } }, 400, second.leaseToken)
  await work(`${path}/complete`, other.token, completed, 200, second.leaseToken)
  await work(`${path}/complete`, other.token, completed, 200, second.leaseToken)
  await work(`${path}/input`, other.token, undefined, [404, 409], second.leaseToken)
  assert.deepEqual((await manage(path)).job.result, completed.result)
  await manage(`/workers/${other.worker.id}`, { status: 'revoked' }, 200, undefined, 'PATCH')
  await work('/session', other.credential, {}, 401)
  const ocr = await onboard('OCR only', { ...model, task: 'image.ocr' })
  const ocrJob = { ...enqueue, workerId: ocr.worker.id, grant: ocr.worker.grants[0] }
  assert.equal((await manage('/jobs', ocrJob, 202)).queued, 1)
  const lease = await claim(ocr.token)
  assert.equal(lease.task, 'image.ocr')
  assertExecuted(lease, ocr.worker.grants[0])
  const complete = (text, status) => work(`/jobs/${lease.id}/complete`, ocr.token,
    { schemaVersion: 1, result: { text } }, status, lease.leaseToken)
  await complete('fixture', 200)
  await complete('fixture', 200)
  await complete('fixture ', 409)
  assertExecuted((await manage(`/jobs/${lease.id}`)).job, ocr.worker.grants[0])
  assert.equal((await manage(`/jobs/${lease.id}`)).job.result, null)
  const embedding = await onboard('Embedding only', { ...model, task: 'image.embedding' })
  assert.equal((await manage('/jobs', { ...enqueue, workerId: embedding.worker.id, grant: embedding.worker.grants[0] }, 202)).queued, 1)
  const vectorLease = await claim(embedding.token)
  assert.equal(vectorLease.task, 'image.embedding')
  const vectorPath = `/jobs/${vectorLease.id}`
  const vector = Array.from({ length: 1536 }, (_, i) => Math.sin(i))
  vector[1] = -0.25
  vector[1535] = 0.75
  const submitVector = (values, status) => work(`${vectorPath}/complete`, embedding.token,
    { schemaVersion: 1, result: { vector: values } }, status, vectorLease.leaseToken)
  for (let i = 0; i < 2; i++) {
    const response = await submitVector(vector, 200)
    assert.ok(response.status === 'completed' && Object.keys(response).length === 1)
  }
  await submitVector(vector.with(1, -0.5), 409)
  const detail = (await manage(vectorPath)).job
  const listing = (await manage(`/jobs?workerId=${embedding.worker.id}`)).jobs
  assert.ok(detail.result === null && listing.length === 1 && listing[0].result === null)
  assert.ok(!JSON.stringify([detail, listing]).includes('"vector"'))
  console.log('OK: embedding completion replayed, conflict rejected, admin list and detail private')
  const crash = await onboard('Lost worker', profile)
  const waiting = work('/jobs/claim', crash.token, { waitSeconds: 5 })
  // Legacy explicit backfill (workerId+concrete grant) still works and
  // queues blank for classification; task-only dedupes onto the same row.
  const batch = await manage('/backfill', { workerId: crash.worker.id, grant: profile }, 202)
  assert.deepEqual(batch, { queued: 1, nextCursor: null })
  assertExecuted((await waiting).job, profile)
  assert.equal((await manage('/backfill', { grant: { task: 'image.classification' } }, 202)).queued, 0)
  console.log('OK: one-time enrollment, scoped WebP, owner+task queueing with execution binding, concurrent claim, rotation, pause, revoke and result replay')
}
