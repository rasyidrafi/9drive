import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpError } from '../../src/utils/http-error.js'
import { FACE_DIMENSION } from '../../src/modules/ai/face-pipeline.js'
import { derivePoints, parseSpaces } from '../../src/modules/ai/vector/points.js'
import { searchEvidence, searchSimilar } from '../../src/modules/ai/vector-search.js'
import type { Hit, Source, Space, Store, VectorConfig } from '../../src/modules/ai/vector/types.js'
import { faceGrant, faceQuality, faceVector } from './face-fixture.js'

// The Prisma client is replaced below before Prisma-backed modules load. Its
// $queryRaw stub mirrors loadSources(): only jobs that are completed, backed
// by an active image file owned by the caller, with consent for their task
// may be returned as sources (for the reference and for candidates alike).

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'job-ref',
    userId: 'owner-1',
    fileId: 'file-ref',
    task: 'image.embedding',
    modelId: 'org/model',
    modelRevision: 'V1',
    result: { vector: [3, 4] },
    ...overrides,
  }
}

const imageSpaceInput = { task: 'image.embedding', modelId: 'org/model', modelRevision: 'V1', dimension: 2 }
const faceSpaceInput = { ...faceGrant, dimension: FACE_DIMENSION }
const [imageSpace, faceSpace] = parseSpaces([imageSpaceInput, faceSpaceInput])

function faceResult(vectors: number[][]) {
  return {
    faces: vectors.map(components => ({
      frameIndex: 0, box: [0.1, 0.2, 0.8, 0.9], score: 0.9, quality: faceQuality,
      vector: faceVector(...components.map((value) => value / Math.hypot(...components))),
    })),
  }
}

function hitFor(space: Space, source: Source, slot: number, score: number): Hit {
  const point = derivePoints(space, source)[slot]
  assert.ok(point, 'fixture point exists')
  return { id: point.id, payload: point.payload, score }
}

/** In-memory stand-in for the eligibility predicate in source.ts. */
type Eligibility = { completed: boolean; activeFile: boolean; consented: boolean }
const alwaysEligible: Eligibility = { completed: true, activeFile: true, consented: true }

/** A fake Qdrant store serving a fixed, score-ordered hit list with offsets. */
function fakeStore(hits: Hit[], options: { healthy?: boolean; fail?: boolean } = {}): Store & { searches: { limit: number; offset: number }[] } {
  const searches: { limit: number; offset: number }[] = []
  return {
    searches,
    async healthy() { return options.healthy ?? true },
    async ensure() {},
    async replace() {},
    async search({ limit, offset }) {
      searches.push({ limit, offset })
      if (options.fail) throw new Error('qdrant down: internal detail')
      return hits.slice(offset, offset + limit)
    },
    async collections() { return [] },
    async drop() {},
  }
}

function config(store: Store, spaces: Space[] = [imageSpace, faceSpace]): VectorConfig {
  return { spaces, store, intervalMs: 1000 }
}

test('bounded evidence search reports exhaustion separately from a saturated search', async () => {
  const source = makeSource()
  const hit = hitFor(imageSpace, source, 0, 0.9)
  const hits = Array.from({ length: 256 }, (_, index) => ({ ...hit, id: `hit-${index}` }))
  const options = { ownerId: source.userId, space: imageSpace, vector: [0.6, 0.8], floor: 0.7 }
  const full = fakeStore(hits)
  assert.equal((await searchEvidence(full, options)).complete, false)
  assert.deepEqual(full.searches.map(({ offset }) => offset), [0, 64, 128, 192])
  const exhausted = await searchEvidence(fakeStore(hits.slice(0, 101)), options)
  assert.equal(exhausted.complete, true)
  assert.equal(exhausted.hits.length, 101)
  assert.equal((await searchEvidence(fakeStore([...hits.slice(0, 64), hits[0]]), options)).complete, false)
})

async function expectHttpError(promise: Promise<unknown>, status: number, message: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`)
    assert.equal(error.status, status)
    assert.equal(error.message, message)
    return true
  })
}

// The Prisma stub is installed by setup() in each scenario before searchSimilar
// runs; Prisma-backed helpers (loadSources) are loaded lazily there.
async function loadModules(jobs: Map<string, { source: Source; eligibility: Eligibility }>) {
  const stubQueryRaw = async (query: unknown, ...rest: unknown[]) => {
    // loadSources interpolates the owner and job ids as tagged-template
    // substitutions; collect every string parameter from either call shape.
    const rows: Source[] = []
    const params = new Set<string>()
    const collect = (value: unknown) => {
      if (typeof value === 'string') params.add(value)
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>
        if (Array.isArray(record.values)) for (const item of record.values) collect(item)
      }
    }
    collect(query)
    for (const value of rest) collect(value)
    const owner = params.has('owner-1') ? 'owner-1' : params.has('owner-2') ? 'owner-2' : undefined
    for (const [id, entry] of jobs) {
      if (!params.has(id)) continue
      const { source, eligibility } = entry
      if (!eligibility.completed || !eligibility.activeFile || !eligibility.consented) continue
      if (owner && source.userId !== owner) continue
      rows.push(source)
    }
    return rows
  }
  const { prisma } = await import('../../src/config/prisma.js')
  const original = prisma.$queryRaw
  Reflect.set(prisma, '$queryRaw', stubQueryRaw)
  return { prisma, original }
}

test('image search returns owner-only, revalidated matches sorted by score and excludes itself', async (t) => {
  const reference = makeSource()
  const near = makeSource({ id: 'job-near', fileId: 'file-near', result: { vector: [4, 3] } })
  const far = makeSource({ id: 'job-far', fileId: 'file-far', result: { vector: [0, 5] } })
  const jobs = new Map([
    ['job-ref', { source: reference, eligibility: alwaysEligible }],
    ['job-near', { source: near, eligibility: alwaysEligible }],
    ['job-far', { source: far, eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  const store = fakeStore([
    hitFor(imageSpace, reference, 0, 1),
    hitFor(imageSpace, near, 0, 0.8),
    hitFor(imageSpace, far, 0, -0.2),
  ])
  const result = await searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 10 } })
  assert.deepEqual(result, {
    matches: [
      { fileId: 'file-near', jobId: 'job-near', slot: 0, score: 0.8 },
      { fileId: 'file-far', jobId: 'job-far', slot: 0, score: -0.2 },
    ],
  })
  assert.deepEqual(Object.keys(result.matches[0]).sort(), ['fileId', 'jobId', 'score', 'slot'])
})

test('face search is zero-based per slot and never crosses into the image space', async (t) => {
  const reference = makeSource({ ...faceGrant, result: faceResult([[3, 4], [0, 2]]) })
  const sameFace = makeSource({ ...faceGrant, id: 'job-face', fileId: 'file-face', result: faceResult([[4, 3]]) })
  const imageCandidate = makeSource({ id: 'job-img', fileId: 'file-img', result: { vector: [4, 3] } })
  const jobs = new Map([
    ['job-ref', { source: reference, eligibility: alwaysEligible }],
    ['job-face', { source: sameFace, eligibility: alwaysEligible }],
    ['job-img', { source: imageCandidate, eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  const store = fakeStore([
    hitFor(faceSpace, reference, 1, 1),
    hitFor(faceSpace, reference, 0, 0.8),
    hitFor(faceSpace, sameFace, 0, 0.96),
    { id: 'spoofed-image-point', payload: derivePoints(faceSpace, sameFace)[0].payload, score: 0.99 },
  ])
  const result = await searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 1, limit: 5 } })
  assert.deepEqual(result.matches, [
    { fileId: 'file-face', jobId: 'job-face', slot: 0, score: 0.96 },
    { fileId: reference.fileId, jobId: reference.id, slot: 0, score: 0.8 },
  ])
})

test('missing, foreign, ineligible or out-of-range references are a uniform 404', async (t) => {
  const jobs = new Map<string, { source: Source; eligibility: Eligibility }>([
    ['job-ref', { source: makeSource(), eligibility: alwaysEligible }],
    ['job-foreign', { source: makeSource({ id: 'job-foreign', userId: 'owner-2' }), eligibility: alwaysEligible }],
    ['job-deleted', { source: makeSource({ id: 'job-deleted', fileId: 'file-gone' }), eligibility: { ...alwaysEligible, activeFile: false } }],
    ['job-noconsent', { source: makeSource({ id: 'job-noconsent' }), eligibility: { ...alwaysEligible, consented: false } }],
    ['job-pending', { source: makeSource({ id: 'job-pending' }), eligibility: { ...alwaysEligible, completed: false } }],
    ['job-face-ref', { source: makeSource({ ...faceGrant, id: 'job-face-ref', result: faceResult([[3, 4]]) }), eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))
  const store = fakeStore([])

  for (const input of [
    { jobId: 'job-missing', slot: 0, limit: 5 },
    { jobId: 'job-foreign', slot: 0, limit: 5 },
    { jobId: 'job-deleted', slot: 0, limit: 5 },
    { jobId: 'job-noconsent', slot: 0, limit: 5 },
    { jobId: 'job-pending', slot: 0, limit: 5 },
    { jobId: 'job-ref', slot: 1, limit: 5 },
    { jobId: 'job-face-ref', slot: 1, limit: 5 },
    { jobId: 'job-ref', slot: -1, limit: 5 },
    { jobId: 'job-ref', slot: 0, limit: 0 },
    { jobId: 'job-ref', slot: 0, limit: 101 },
  ]) {
    await expectHttpError(searchSimilar(config(store), { userId: 'owner-1', input }), 404, 'Similarity reference not found.')
  }
  assert.equal(store.searches.length, 0, 'no Qdrant search runs for an ineligible reference')
})

test('stale, foreign, consent-withdrawn and tampered hits are dropped while paging continues', async (t) => {
  const reference = makeSource()
  const good = makeSource({ id: 'job-good', fileId: 'file-good', result: { vector: [4, 3] } })
  const withdrawn = makeSource({ id: 'job-withdrawn', fileId: 'file-withdrawn', result: { vector: [4, 3] } })
  const deleted = makeSource({ id: 'job-deleted', fileId: 'file-deleted', result: { vector: [4, 3] } })
  const foreign = makeSource({ id: 'job-foreign', userId: 'owner-2', fileId: 'file-foreign', result: { vector: [4, 3] } })
  const jobs = new Map([
    ['job-ref', { source: reference, eligibility: alwaysEligible }],
    ['job-good', { source: good, eligibility: alwaysEligible }],
    ['job-withdrawn', { source: withdrawn, eligibility: { ...alwaysEligible, consented: false } }],
    ['job-deleted', { source: deleted, eligibility: { ...alwaysEligible, activeFile: false } }],
    ['job-foreign', { source: foreign, eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  const goodHit = hitFor(imageSpace, good, 0, 0.5)
  const tampered = { ...goodHit, id: 'tampered-point-id', payload: { ...goodHit.payload } }
  const fingerprintSpoof = { id: 'spoofed-point-id', payload: { ...goodHit.payload, fingerprint: 'a'.repeat(64) }, score: 0.99 }
  const foreignHit = hitFor(imageSpace, foreign, 0, 0.98)
  const hits: Hit[] = [
    { ...hitFor(imageSpace, withdrawn, 0, 0.97) },
    { ...hitFor(imageSpace, deleted, 0, 0.96) },
    foreignHit,
    fingerprintSpoof,
    { id: tampered.id, payload: tampered.payload, score: 0.95 },
    goodHit,
  ]
  const store = fakeStore(hits)
  const result = await searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 5 } })
  assert.deepEqual(result.matches, [{ fileId: 'file-good', jobId: 'job-good', slot: 0, score: 0.5 }])
  assert.ok(store.searches.length >= 1)
})

test('pagination walks past a full page of stale hits to reach valid matches', async (t) => {
  const reference = makeSource()
  const jobs = new Map<string, { source: Source; eligibility: Eligibility }>([
    ['job-ref', { source: reference, eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  const staleHits: Hit[] = Array.from({ length: 100 }, (_, index) => {
    const source = makeSource({ id: `job-stale-${index}`, fileId: `file-stale-${index}`, result: { vector: [4, 3] } })
    jobs.set(source.id, { source, eligibility: { ...alwaysEligible, consented: false } })
    return hitFor(imageSpace, source, 0, 1 - index / 1000)
  })
  const good = makeSource({ id: 'job-good', fileId: 'file-good', result: { vector: [4, 3] } })
  jobs.set('job-good', { source: good, eligibility: alwaysEligible })
  const store = fakeStore([...staleHits, hitFor(imageSpace, good, 0, 0.1)])

  const result = await searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 3 } })
  assert.deepEqual(result.matches, [{ fileId: 'file-good', jobId: 'job-good', slot: 0, score: 0.1 }])
  assert.deepEqual(store.searches.map(s => s.offset), [0, 100])
})

test('unhealthy or failing Qdrant surfaces a generic 503 without leaking details', async (t) => {
  const jobs = new Map([['job-ref', { source: makeSource(), eligibility: alwaysEligible }]])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  await expectHttpError(
    searchSimilar(config(fakeStore([], { healthy: false })), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 5 } }),
    503, 'Similarity search is unavailable.',
  )
  await expectHttpError(
    searchSimilar(config(fakeStore([], { fail: true })), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 5 } }),
    503, 'Similarity search is unavailable.',
  )
})

test('results are capped at the requested limit', async (t) => {
  const reference = makeSource()
  const jobs = new Map<string, { source: Source; eligibility: Eligibility }>([
    ['job-ref', { source: reference, eligibility: alwaysEligible }],
  ])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))

  const hits: Hit[] = Array.from({ length: 5 }, (_, index) => {
    const source = makeSource({ id: `job-${index}`, fileId: `file-${index}`, result: { vector: [4, 3] } })
    jobs.set(source.id, { source, eligibility: alwaysEligible })
    return hitFor(imageSpace, source, 0, 0.9 - index * 0.1)
  })
  const store = fakeStore([hitFor(imageSpace, reference, 0, 1), ...hits])
  const result = await searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 2 } })
  assert.deepEqual(result.matches.map(m => m.jobId), ['job-0', 'job-1'])
})

test('revocation during the remote request invalidates the reference, even on an empty page', async t => {
  const jobs = new Map([['job-ref', { source: makeSource(), eligibility: alwaysEligible }]])
  const { prisma, original } = await loadModules(jobs)
  t.after(() => Reflect.set(prisma, '$queryRaw', original))
  const store = fakeStore([])
  store.search = async () => { jobs.clear(); return [] }
  await expectHttpError(searchSimilar(config(store), { userId: 'owner-1', input: { jobId: 'job-ref', slot: 0, limit: 1 } }),
    404, 'Similarity reference not found.')
})
