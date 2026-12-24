import assert from 'node:assert/strict'

// Run only on the disposable internal Compose network, through nginx like a
// remote classifier. Never print response bodies, worker IDs or tokens.
async function call(path, token, data, expected = 200, lease, method) {
  const response = await fetch(`http://frontend/api${path}`, {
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
  if (response.status >= 400) return
  if (path.endsWith('/input')) {
    assert.equal(response.headers.get('content-type'), 'image/webp')
    const body = Buffer.from(await response.arrayBuffer())
    assert.equal(body.toString('ascii', 8, 12), 'WEBP')
    assert.ok(!body.includes('EXIF') && !body.includes('XMP '))
    return
  }
  return response.json()
}
const { accessToken: admin } = await call('/auth/login', null, { email: 'owner@example.invalid', password: process.env.FIXTURE_PASSWORD })
const manage = (path, ...args) => call(`/system/ai${path}`, admin, ...args)
const work = (path, ...args) => call(`/worker/v1${path}`, ...args)
const profile = { task: 'image.classification', modelId: 'example/palette', modelRevision: 'v1' }
const create = (name, grants) => manage('/workers', {
  name, grants, maxConcurrency: 1, ...(grants.some(g => g.task === 'face.analysis') && { faceConsent: true }),
}, 201)
async function onboard(name, grant) {
  const grants = [grant]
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
const stage = process.argv[2]
const tasks = ['image.classification', 'image.embedding', 'face.analysis', 'image.object_detection', 'image.ocr', 'image.caption']
const grants = tasks.map((task, index) => ({ task, modelId: `fixture/multi-${index}`, modelRevision: `v${index}` }))
grants.push({ ...grants[1], modelId: 'fixture/multi-alt', modelRevision: 'v7' })
if (stage === 'grants') {
  process.stdout.write(JSON.stringify(grants))
} else if (stage === 'multi') {
  const config = { name: 'Six tasks', maxConcurrency: 1, grants }
  await manage('/workers', config, 400)
  await manage('/workers', { name: 'Missing grants', maxConcurrency: 1, modelId: 'fixture', modelRevision: 'v1' }, 400)
  const { worker, enrollmentToken } = await create(config.name, grants)
  const registration = { enrollmentToken, protocolVersion: 1 }
  await work('/register', null, { ...registration, grants: grants.slice(1) }, 400)
  await work('/register', null, { ...registration, grants: [...grants.slice(1), { ...grants[0], modelRevision: 'V0' }] }, 400)
  const { files } = await call('/gallery?kind=photo', admin)
  const enqueue = { workerId: worker.id, fileIds: [files[0].id] }
  await manage('/jobs', enqueue, 400)
  await manage('/jobs', { ...enqueue, grant: grants[2] }, 400)
  await manage('/backfill', { workerId: worker.id, grant: grants[2] }, 400)
  for (const grant of grants) {
    const body = { ...enqueue, grant, ...(grant.task === 'face.analysis' && { faceConsent: true }) }
    assert.equal((await manage('/jobs', body, 202)).queued, 1)
    assert.equal((await manage('/jobs', body, 202)).queued, 0)
  }
  // Each field exists in the approved set; none of these triples do.
  const crossed = [{ ...grants[1], modelRevision: 'v7' }, { ...grants[0], task: 'image.caption' }]
  for (const grant of crossed) {
    await manage('/jobs', { ...enqueue, grant }, 400)
    const wrong = await onboard('Cross-pair', grant)
    assert.equal(await claim(wrong.token), null)
    assert.equal((await manage('/jobs', { ...enqueue, grant, workerId: wrong.worker.id }, 202)).queued, 1)
  }
  assert.equal((await manage(`/jobs?workerId=${worker.id}`)).counts.queued, grants.length)
  process.stdout.write(enrollmentToken + '\n')
} else if (stage === 'multi-verify') {
  const { jobs } = await manage('/jobs')
  const completed = jobs.filter(job => job.modelId.startsWith('fixture/multi-') && job.status === 'completed')
  assert.equal(completed.length, grants.length)
  for (const grant of grants) {
    const job = completed.find(job => Object.entries(grant).every(([key, value]) => job[key] === value))
    assert.ok(job)
    if (job.task !== 'image.classification') {
      assert.ok(job.result === null)
      assert.ok((await manage(`/jobs/${job.id}`)).job.result === null)
    }
  }
  assert.equal(jobs.filter(job => job.modelId.startsWith('fixture/multi-') && job.status === 'queued').length, 2)
  console.log('OK: one Python credential pulled all six tasks with seven exact grants over TLS, excluding cross-pairs')
} else if (stage === 'enroll') {
  const { enrollmentToken } = await create('External Python classifier', [profile])
  process.stdout.write(enrollmentToken + '\n')
} else if (stage === 'verify') {
  const { jobs } = await manage('/jobs')
  const job = jobs.find(j => j.modelId === profile.modelId)
  assert.equal(job.status, 'completed')
  assert.equal(job.attempt, 2)
  assert.deepEqual(job.result, { labels: [{ label: 'green', score: 1 }] })
  console.log('OK: external Python classifier recovered a lost lease without Redis and identified the green preview')
} else {
  const model = { ...profile, modelId: 'fixture/A' }
  const a = await onboard('Worker A', model)
  const b = await onboard('Worker B', model)
  const wrong = await onboard('Incompatible profile', { ...model, modelId: 'fixture/a' })
  const { files } = await call('/gallery', admin)
  const enqueue = { fileIds: [files[0].id], workerId: a.worker.id, grant: model }
  assert.equal((await manage('/jobs', enqueue, 202)).queued, 1)
  assert.equal((await manage('/jobs', enqueue, 202)).queued, 0)
  assert.equal(await claim(wrong.token), null)
  const jobs = await Promise.all([claim(a.token), claim(a.token), claim(b.token)])
  assert.equal(jobs.filter(Boolean).length, 1)
  const first = jobs.find(Boolean)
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
  const completed = { schemaVersion: 1, result: { labels: [{ label: 'fixture', score: 0.9 }] } }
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
  const complete = (text, status) => work(`/jobs/${lease.id}/complete`, ocr.token,
    { schemaVersion: 1, result: { text } }, status, lease.leaseToken)
  await complete('fixture', 200)
  await complete('fixture', 200)
  await complete('fixture ', 409)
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
  const batch = await manage('/backfill', { workerId: crash.worker.id, grant: profile }, 202)
  assert.deepEqual(batch, { queued: 1, nextCursor: null })
  assert.equal((await waiting).job.attempt, 1)
  console.log('OK: one-time enrollment, scoped WebP, model matching, concurrent claim, rotation, pause, revoke and result replay')
}
