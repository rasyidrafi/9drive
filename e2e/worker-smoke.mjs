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
const profile = { modelId: 'example/palette', modelRevision: 'v1' }
const create = (name, model = profile) => manage('/workers', { name, ...model, maxConcurrency: 1 }, 201)
async function onboard(name, model) {
  const { worker, enrollmentToken } = await create(name, model)
  const payload = { enrollmentToken, protocolVersion: 1, capabilities: ['image.classification'], ...model }
  const { credential } = await work('/register', null, payload, 201)
  await work('/register', null, payload, 401)
  const { accessToken } = await work('/session', credential, {})
  await work('/heartbeat', accessToken, {})
  await call('/system/ai/jobs', accessToken, undefined, 401)
  return { worker, credential, token: accessToken }
}
const claim = async token => (await work('/jobs/claim', token, { waitSeconds: 0 })).job
const stage = process.argv[2]
if (stage === 'enroll') {
  const { enrollmentToken } = await create('External Python classifier')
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
  const enqueue = { fileIds: [files[0].id], workerId: a.worker.id }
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
  await work(`${path}/complete`, other.token, completed, 200, second.leaseToken)
  await work(`${path}/complete`, other.token, completed, 200, second.leaseToken)
  await work(`${path}/input`, other.token, undefined, [404, 409], second.leaseToken)
  assert.deepEqual((await manage(path)).job.result, completed.result)
  await manage(`/workers/${other.worker.id}`, { status: 'revoked' }, 200, undefined, 'PATCH')
  await work('/session', other.credential, {}, 401)
  const crash = await onboard('Lost worker', profile)
  const waiting = work('/jobs/claim', crash.token, { waitSeconds: 5 })
  const batch = await manage('/backfill', { workerId: crash.worker.id }, 202)
  assert.deepEqual(batch, { queued: 1, nextCursor: null })
  assert.equal((await waiting).job.attempt, 1)
  console.log('OK: one-time enrollment, scoped WebP, model matching, concurrent claim, rotation, pause, revoke and result replay')
}
