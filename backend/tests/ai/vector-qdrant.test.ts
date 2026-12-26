import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createStore } from '../../src/modules/ai/vector/qdrant.js'
import type { Payload, Point, Space } from '../../src/modules/ai/vector/types.js'

const COLLECTION = `nine_vector_${'a'.repeat(64)}`
const COLLECTION_B = `nine_vector_${'b'.repeat(64)}`
const BASE = 'http://qdrant.test:6333'

const space = (overrides: Partial<Space> = {}): Space => ({
  task: 'image.embedding',
  modelId: 'fixture-model',
  modelRevision: 'rev-1',
  dimension: 3,
  collection: COLLECTION,
  ...overrides,
})

const payload = (overrides: Partial<Payload> = {}): Payload => ({
  ownerId: 'owner-1',
  jobId: 'job-1',
  fileId: 'file-1',
  slot: 0,
  fingerprint: 'fingerprint-1',
  ...overrides,
})

const pointId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const makePoint = (n: number, vector: number[], overrides: Partial<Payload> = {}): Point => ({
  id: pointId(n),
  payload: payload({ slot: n, fingerprint: `fp-${n}`, ...overrides }),
  vector,
})

type Call = { url: string; method: string; init: RequestInit; body: any }
type Handler = (call: Call) => Response | Promise<Response>

function jsonResponse(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function installFetch(t: TestContext, handler: Handler): Call[] {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    let body: unknown
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body) } catch { body = init.body }
    }
    const call: Call = { url: String(input), method: init?.method ?? 'GET', init: init ?? {}, body }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = original })
  return calls
}

function cosine(a: number[], b: number[]): number {
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denominator = Math.sqrt(normA) * Math.sqrt(normB)
  return denominator === 0 ? 0 : dot / denominator
}

type FakePoint = { id: string; vector: number[]; payload: Payload }
type FakeCollection = {
  size: number
  distance: string
  schema: Record<string, unknown>
  points: Map<string, FakePoint>
}

function keywordIndex() {
  return { data_type: 'keyword', params: { type: 'keyword' } }
}

// Minimal in-memory Qdrant v1.15.5-shaped REST fake (no live service).
class FakeQdrant {
  collections = new Map<string, FakeCollection>()
  extraCollectionNames: string[] = []
  reverseSearch = false
  scrollNextOffsetOverride: string | null = null

  seed(name: string, options: { size?: number; distance?: string; schema?: Record<string, unknown>; points?: FakePoint[] } = {}): FakeCollection {
    const collection: FakeCollection = {
      size: options.size ?? 3,
      distance: options.distance ?? 'Cosine',
      schema: options.schema ?? {},
      points: new Map(),
    }
    for (const point of options.points ?? []) collection.points.set(String(point.id), point)
    this.collections.set(name, collection)
    return collection
  }

  addPoint(name: string, point: FakePoint): void {
    this.seed(name, { points: [point] }).points.set(String(point.id), point)
  }

  jobPoints(name: string, jobId: string): FakePoint[] {
    return [...(this.collections.get(name)?.points.values() ?? [])]
      .filter(point => point.payload.jobId === jobId)
      .sort((a, b) => a.payload.slot - b.payload.slot)
  }

  handle(call: Call): Response {
    const url = new URL(call.url)
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const body = (call.body ?? {}) as Record<string, any>
    if (segments[0] === 'healthz' || url.pathname === '/healthz') return new Response('ok', { status: 200 })
    if (segments.length === 1 && segments[0] === 'collections' && call.method === 'GET') {
      return jsonResponse(200, {
        result: { collections: [...this.collections.keys(), ...this.extraCollectionNames].map(name => ({ name })) },
      })
    }
    if (segments[0] !== 'collections' || segments.length < 2) return jsonResponse(404, { status: { error: 'not found' } })
    const name = segments[1]
    const rest = segments.slice(2)

    if (rest.length === 0) {
      if (call.method === 'GET') {
        const collection = this.collections.get(name)
        if (!collection) return jsonResponse(404, { status: { error: 'not found' } })
        return jsonResponse(200, {
          result: {
            status: 'green',
            config: {
              params: {
                vectors: { size: collection.size, distance: collection.distance },
                shard_number: 1,
              },
            },
            payload_schema: collection.schema,
          },
        })
      }
      if (call.method === 'PUT') {
        if (this.collections.has(name)) return jsonResponse(409, { status: { error: 'already exists' } })
        this.seed(name, { size: body.vectors.size, distance: body.vectors.distance })
        return jsonResponse(200, { result: true })
      }
      if (call.method === 'DELETE') {
        if (!this.collections.delete(name)) return jsonResponse(404, { status: { error: 'not found' } })
        return jsonResponse(200, { result: true })
      }
    }

    const collection = this.collections.get(name)
    if (!collection) return jsonResponse(404, { status: { error: 'not found' } })

    if (rest.length === 1 && rest[0] === 'index' && call.method === 'PUT') {
      collection.schema[body.field_name] = { data_type: body.field_schema }
      return jsonResponse(200, { result: true })
    }

    if (rest[0] === 'points' && rest[1] === 'scroll' && call.method === 'POST') {
      const must = Array.isArray(body.filter?.must) ? body.filter.must : []
      const job = must.find((entry: any) => entry.key === 'jobId')?.match?.value
      const filtered = [...collection.points.values()]
        .filter(point => job === undefined || point.payload.jobId === job)
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
      const start = body.offset === undefined ? 0 : Number(body.offset)
      const page = filtered.slice(start, start + (body.limit ?? 100))
      const next = this.scrollNextOffsetOverride
        ?? (start + page.length < filtered.length ? String(start + page.length) : null)
      return jsonResponse(200, {
        result: {
          points: page.map(point => ({ id: point.id, payload: { ...point.payload } })),
          next_page_offset: next,
        },
      })
    }

    if (rest.length === 1 && rest[0] === 'points' && call.method === 'PUT') {
      for (const point of body.points ?? []) {
        collection.points.set(String(point.id), { id: point.id, vector: point.vector, payload: point.payload })
      }
      return jsonResponse(200, { result: { operation_id: 1, status: 'acknowledged' } })
    }

    if (rest.length === 2 && rest[0] === 'points' && rest[1] === 'delete' && call.method === 'POST') {
      for (const id of body.points ?? []) collection.points.delete(String(id))
      return jsonResponse(200, { result: { operation_id: 2, status: 'acknowledged' } })
    }

    if (rest.length === 2 && rest[0] === 'points' && rest[1] === 'search' && call.method === 'POST') {
      const must = Array.isArray(body.filter?.must) ? body.filter.must : []
      const owner = must.find((entry: any) => entry.key === 'ownerId')?.match?.value
      const scored = [...collection.points.values()]
        .filter(point => owner === undefined || point.payload.ownerId === owner)
        .map(point => ({ id: point.id, payload: { ...point.payload }, score: cosine(body.vector, point.vector) }))
        .filter(point => body.score_threshold === undefined || point.score >= body.score_threshold)
        .sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)))
      if (this.reverseSearch) scored.reverse()
      const page = scored.slice(body.offset ?? 0, (body.offset ?? 0) + (body.limit ?? scored.length))
      return jsonResponse(200, { result: page })
    }

    return jsonResponse(404, { status: { error: 'unknown route' } })
  }
}

test('exact evidence search applies its score threshold within the owner filter', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION, { points: [
    makePoint(1, [1, 0, 0]),
    makePoint(2, [0, 1, 0]),
    makePoint(3, [1, 0, 0], { ownerId: 'another-owner' }),
  ] })
  const calls = installFetch(t, (call) => fake.handle(call))
  const store = createStore(BASE, 'test-api-key')
  const input = { space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 10, offset: 0 }
  assert.deepEqual((await store.search({ ...input, scoreThreshold: 0.61 })).map(({ id }) => id), [pointId(1)])
  assert.equal(calls[0].body.score_threshold, 0.61)
  assert.deepEqual(calls[0].body.params, { exact: true })
  await assert.rejects(store.search({ ...input, scoreThreshold: Number.NaN }))
  assert.equal(calls.length, 1)
})

test('ensure creates a Cosine collection and keyword indexes for ownerId and jobId', async (t) => {
  const fake = new FakeQdrant()
  const calls = installFetch(t, call => fake.handle(call))
  const store = createStore(`${BASE}/`, 'test-api-key')
  await store.ensure(space())

  const create = calls.find(call => call.method === 'PUT' && new URL(call.url).pathname === `/collections/${COLLECTION}`)
  assert.ok(create)
  assert.deepEqual(create.body, { vectors: { size: 3, distance: 'Cosine' } })
  assert.equal(create.init.redirect, 'error')
  assert.ok(create.init.signal instanceof AbortSignal)
  assert.equal(new Headers(create.init.headers).get('api-key'), 'test-api-key')

  const indexes = calls.filter(call => new URL(call.url).pathname.endsWith('/index'))
  assert.deepEqual(indexes.map(call => call.body), [
    { field_name: 'ownerId', field_schema: 'keyword' },
    { field_name: 'jobId', field_schema: 'keyword' },
  ])
  assert.ok(indexes.every(call => call.method === 'PUT'))
  assert.equal(fake.collections.get(COLLECTION)?.size, 3)
  assert.equal(fake.collections.get(COLLECTION)?.distance, 'Cosine')
})

test('ensure accepts a matching collection and only indexes missing keyword fields', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION, { schema: { ownerId: keywordIndex(), jobId: keywordIndex() } })
  const calls = installFetch(t, call => fake.handle(call))
  await createStore(BASE).ensure(space())
  assert.deepEqual(calls.map(call => call.method), ['GET'])

  calls.length = 0
  fake.seed(COLLECTION_B, { schema: { ownerId: keywordIndex() } })
  await createStore(BASE).ensure(space({ collection: COLLECTION_B }))
  const indexes = calls.filter(call => new URL(call.url).pathname.endsWith('/index'))
  assert.deepEqual(indexes.map(call => call.body), [{ field_name: 'jobId', field_schema: 'keyword' }])
})

test('ensure rechecks collection schema when a peer wins creation', async (t) => {
  for (const size of [3, 4]) {
    await t.test(`peer collection dimension ${size}`, async (t) => {
      const fake = new FakeQdrant()
      const path = `/collections/${COLLECTION}`
      const calls = installFetch(t, call => {
        if (call.method === 'PUT' && new URL(call.url).pathname === path) {
          fake.seed(COLLECTION, { size, schema: { ownerId: keywordIndex() } })
        }
        return fake.handle(call)
      })
      const ensure = createStore(BASE).ensure(space())
      if (size === 3) {
        await ensure
        assert.deepEqual(calls.map(call => call.method), ['GET', 'PUT', 'GET', 'PUT'])
        assert.deepEqual(calls.at(-1)?.body, { field_name: 'jobId', field_schema: 'keyword' })
      } else {
        await assert.rejects(ensure, /configuration mismatch/)
        assert.deepEqual(calls.map(call => call.method), ['GET', 'PUT', 'GET'])
      }
    })
  }
})

test('ensure rejects mismatched existing collection configuration without writing', async (t) => {
  const cases: Array<[string, { size?: number; distance?: string; schema?: Record<string, unknown> }]> = [
    ['different dimension', { size: 4 }],
    ['different distance', { distance: 'Euclid' }],
    ['non-keyword ownerId index', { schema: { ownerId: { data_type: 'integer' }, jobId: keywordIndex() } }],
    ['non-keyword jobId index', { schema: { ownerId: keywordIndex(), jobId: { data_type: 'integer' } } }],
  ]
  for (const [label, options] of cases) {
    await t.test(label, async (t) => {
      const fake = new FakeQdrant()
      fake.seed(COLLECTION, { schema: { ownerId: keywordIndex(), jobId: keywordIndex() }, ...options })
      const calls = installFetch(t, call => fake.handle(call))
      await assert.rejects(createStore(BASE).ensure(space()), /configuration mismatch/)
      assert.deepEqual(calls.map(call => call.method), ['GET'])
    })
  }
})

test('replace upserts with wait, removes stale slots, and is idempotent', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION, {
    points: [
      { id: pointId(1), vector: [1, 0, 0], payload: payload({ slot: 0 }) },
      { id: pointId(2), vector: [0, 1, 0], payload: payload({ slot: 1 }) },
      { id: pointId(3), vector: [0, 0, 1], payload: payload({ slot: 2 }) },
      { id: pointId(9), vector: [1, 1, 1], payload: payload({ jobId: 'job-2', slot: 0 }) },
    ],
  })
  const calls = installFetch(t, call => fake.handle(call))
  const store = createStore(BASE)
  const replacement = [
    makePoint(1, [1, 1, 0], { slot: 0 }),
    makePoint(3, [0, 0, 1], { slot: 2 }),
  ]
  await store.replace({ space: space(), jobId: 'job-1', points: replacement })

  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-1').map(point => point.id), [pointId(1), pointId(3)])
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-1')[0].vector, [1, 1, 0])
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-2').map(point => point.id), [pointId(9)])

  const scroll = calls.find(call => call.url.includes('/points/scroll'))
  assert.deepEqual(scroll?.body.filter, { must: [{ key: 'jobId', match: { value: 'job-1' } }] })
  const writes = calls.filter(call => call.url.includes('points'))
  assert.ok(writes.length >= 2)
  assert.ok(writes.filter(call => call.method === 'PUT' || call.url.includes('/delete')).every(call => call.url.includes('wait=true')))
  const deletion = calls.find(call => call.url.includes('/points/delete'))
  assert.deepEqual(deletion?.body, { points: [pointId(2)] })

  calls.length = 0
  await store.replace({ space: space(), jobId: 'job-1', points: replacement })
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-1').map(point => point.id), [pointId(1), pointId(3)])
  assert.equal(calls.filter(call => call.url.includes('/points/delete')).length, 0)

  await store.replace({ space: space(), jobId: 'job-1', points: [] })
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-1'), [])
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-2').map(point => point.id), [pointId(9)])
})

test('replace follows scroll pagination and rejects a repeating scroll offset', async (t) => {
  const fake = new FakeQdrant()
  const many: FakePoint[] = Array.from({ length: 150 }, (_, i) => ({
    id: pointId(i + 1),
    vector: [1, 0, 0],
    payload: payload({ slot: i }),
  }))
  fake.seed(COLLECTION, { points: many })
  const calls = installFetch(t, call => fake.handle(call))
  const store = createStore(BASE)
  await store.replace({ space: space(), jobId: 'job-1', points: [makePoint(1, [0, 1, 0], { slot: 0 })] })
  assert.equal(calls.filter(call => call.url.includes('/points/scroll')).length, 2)
  assert.deepEqual(fake.jobPoints(COLLECTION, 'job-1').map(point => point.id), [pointId(1)])

  await t.test('repeating offset', async (t) => {
    const stuck = new FakeQdrant()
    stuck.seed(COLLECTION, { points: many })
    stuck.scrollNextOffsetOverride = 'stuck-offset'
    installFetch(t, call => stuck.handle(call))
    await assert.rejects(createStore(BASE).replace({ space: space(), jobId: 'job-1', points: [] }), /Invalid Qdrant response/)
  })
})

test('replace validates points before any request', async (t) => {
  const calls = installFetch(t, () => jsonResponse(200, { result: true }))
  const store = createStore(BASE)
  const invalid: Array<[string, Point[]]> = [
    ['wrong dimension', [makePoint(1, [1, 0])]],
    ['non-finite component', [makePoint(1, [1, Number.NaN, 0])]],
    ['duplicate slot', [makePoint(1, [1, 0, 0], { slot: 0 }), makePoint(2, [0, 1, 0], { slot: 0 })]],
    ['duplicate id', [makePoint(1, [1, 0, 0], { slot: 0 }), makePoint(1, [0, 1, 0], { slot: 1 })]],
    ['job mismatch', [makePoint(1, [1, 0, 0], { jobId: 'job-2' })]],
  ]
  for (const [label, points] of invalid) {
    await assert.rejects(store.replace({ space: space(), jobId: 'job-1', points }), /Invalid/, label)
  }
  assert.equal(calls.length, 0)
})

test('search is owner-filtered, exact, score-sorted, and paginated', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION, {
    points: [
      { id: pointId(1), vector: [1, 0, 0], payload: payload({ slot: 0 }) },
      { id: pointId(2), vector: [0, 1, 0], payload: payload({ slot: 1 }) },
      { id: pointId(3), vector: [-1, 0, 0], payload: payload({ slot: 2 }) },
      { id: pointId(4), vector: [1, 0, 0], payload: payload({ ownerId: 'owner-2', slot: 0 }) },
    ],
  })
  fake.reverseSearch = true
  const calls = installFetch(t, call => fake.handle(call))
  const store = createStore(BASE)

  const all = await store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 10, offset: 0 })
  assert.deepEqual(all.map(hit => hit.id), [pointId(1), pointId(2), pointId(3)])
  assert.deepEqual(all.map(hit => hit.score), [1, 0, -1])
  assert.ok(all.every(hit => hit.payload.ownerId === 'owner-1'))

  const searchCall = calls.find(call => call.url.includes('/points/search'))
  assert.ok(searchCall)
  assert.equal(searchCall.method, 'POST')
  assert.deepEqual(searchCall.body.vector, [1, 0, 0])
  assert.deepEqual(searchCall.body.filter, { must: [{ key: 'ownerId', match: { value: 'owner-1' } }] })
  assert.deepEqual(searchCall.body.params, { exact: true })
  assert.equal(searchCall.body.with_vector, false)

  fake.reverseSearch = false
  const firstPage = await store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 2, offset: 0 })
  const secondPage = await store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 2, offset: 2 })
  assert.deepEqual(firstPage.map(hit => hit.id), [pointId(1), pointId(2)])
  assert.deepEqual(secondPage.map(hit => hit.id), [pointId(3)])
})

test('search sorts hits and defensively slices an over-long response', async (t) => {
  const hits = [
    { id: pointId(3), payload: payload({ slot: 2 }), score: -1 },
    { id: pointId(1), payload: payload({ slot: 0 }), score: 1 },
    { id: pointId(4), payload: payload({ slot: 3 }), score: 0.5 },
    { id: pointId(2), payload: payload({ slot: 1 }), score: 0 },
  ]
  installFetch(t, () => jsonResponse(200, { result: hits }))
  const page = await createStore(BASE).search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 2, offset: 1 })
  assert.deepEqual(page.map(hit => hit.id), [pointId(4), pointId(2)])
})

test('search validates response hits and fails closed on cross-owner data', async (t) => {
  const cases: Array<[string, unknown]> = [
    ['cross-owner hit', [{ id: pointId(1), payload: payload({ ownerId: 'owner-2' }), score: 1 }]],
    ['duplicate id', [
      { id: pointId(1), payload: payload({ slot: 0 }), score: 1 },
      { id: pointId(1), payload: payload({ slot: 1 }), score: 0 },
    ]],
    ['invalid slot', [{ id: pointId(1), payload: { ...payload(), slot: -1 }, score: 1 }]],
    ['non-numeric score', [{ id: pointId(1), payload: payload(), score: 'high' }]],
    ['missing payload', [{ id: pointId(1), score: 1 }]],
    ['invalid id', [{ id: { nested: true }, payload: payload(), score: 1 }]],
    ['result is not an array', { points: [] }],
  ]
  for (const [label, result] of cases) {
    await t.test(label, async (t) => {
      installFetch(t, () => jsonResponse(200, { result }))
      await assert.rejects(
        createStore(BASE).search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 10, offset: 0 }),
        /Invalid Qdrant response/,
      )
    })
  }
})

test('search validates arguments before any request', async (t) => {
  const calls = installFetch(t, () => jsonResponse(200, { result: [] }))
  const store = createStore(BASE)
  for (const attempt of [
    () => store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0], limit: 10, offset: 0 }),
    () => store.search({ space: space(), ownerId: 'owner-1', vector: [1, Number.POSITIVE_INFINITY, 0], limit: 10, offset: 0 }),
    () => store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 0, offset: 0 }),
    () => store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 1.5, offset: 0 }),
    () => store.search({ space: space(), ownerId: 'owner-1', vector: [1, 0, 0], limit: 10, offset: -1 }),
    () => store.search({ space: space(), ownerId: ' ', vector: [1, 0, 0], limit: 10, offset: 0 }),
  ]) await assert.rejects(attempt(), /Invalid/)
  assert.equal(calls.length, 0)
})

test('invalid spaces are rejected before any request', async (t) => {
  const calls = installFetch(t, () => jsonResponse(200, { result: true }))
  const store = createStore(BASE)
  await assert.rejects(store.ensure(space({ collection: 'other-collection' })), /Invalid collection name/)
  await assert.rejects(store.ensure(space({ dimension: 0 })), /Invalid vector space/)
  await assert.rejects(store.ensure(space({ dimension: 3.5 })), /Invalid vector space/)
  await assert.rejects(
    store.ensure(space({ task: 'image.caption' as Space['task'] })),
    /Invalid vector space/,
  )
  await assert.rejects(
    store.search({ space: space({ collection: `nine_vector_${'A'.repeat(64)}` }), ownerId: 'owner-1', vector: [1, 0, 0], limit: 1, offset: 0 }),
    /Invalid collection name/,
  )
  assert.equal(calls.length, 0)
})

test('collections returns only the dedicated namespace, sorted and deduplicated', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION_B)
  fake.seed(COLLECTION)
  fake.extraCollectionNames = ['users', 'nine_vector_not-hex', COLLECTION, `nine_vector_${'g'.repeat(64)}`]
  installFetch(t, call => fake.handle(call))
  const store = createStore(BASE)
  assert.deepEqual(await store.collections(), [COLLECTION, COLLECTION_B])

  await t.test('malformed listing', async (t) => {
    installFetch(t, () => jsonResponse(200, { result: { collections: [{ name: 42 }] } }))
    await assert.rejects(createStore(BASE).collections(), /Invalid Qdrant response/)
  })
})

test('drop is restricted to the dedicated namespace and tolerates an absent collection', async (t) => {
  const fake = new FakeQdrant()
  fake.seed(COLLECTION)
  const calls = installFetch(t, call => fake.handle(call))
  const store = createStore(BASE)

  await store.drop(COLLECTION)
  assert.equal(fake.collections.has(COLLECTION), false)
  await store.drop(COLLECTION) // already absent: target state reached

  const before = calls.length
  for (const invalid of [
    'users',
    `nine_vector_${'a'.repeat(63)}`,
    `nine_vector_${'a'.repeat(65)}`,
    `nine_vector_${'A'.repeat(64)}`,
    `nine_vector_${'g'.repeat(64)}`,
    `Nine_vector_${'a'.repeat(64)}`,
    '',
  ]) await assert.rejects(store.drop(invalid), /Invalid collection name/)
  assert.equal(calls.length, before)
})

test('healthy reflects reachability without throwing', async (t) => {
  const fake = new FakeQdrant()
  installFetch(t, call => fake.handle(call))
  assert.equal(await createStore(BASE).healthy(), true)

  await t.test('unreachable and error statuses are unhealthy', async (t) => {
    installFetch(t, () => { throw new Error('dial failed api-key=super-secret') })
    assert.equal(await createStore(BASE).healthy(), false)
    installFetch(t, () => jsonResponse(503, { error: 'api-key=super-secret' }))
    assert.equal(await createStore(BASE).healthy(), false)
  })
})

test('errors are sanitized: no URL, API key, or response body leaks', async (t) => {
  await t.test('transport failure', async (t) => {
    installFetch(t, () => { throw new Error(`connect ${BASE} with api-key=super-secret failed`) })
    await assert.rejects(createStore(BASE, 'super-secret').collections(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Qdrant request failed')
      assert.ok(!(error.message.includes('super-secret')))
      assert.ok(!(error.message.includes('qdrant.test')))
      return true
    })
  })
  await t.test('error status', async (t) => {
    installFetch(t, () => jsonResponse(500, { error: 'token=super-secret at http://internal' }))
    await assert.rejects(createStore(BASE, 'super-secret').collections(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /status 500/)
      assert.ok(!(error.message.includes('super-secret')))
      assert.ok(!(error.message.includes('internal')))
      return true
    })
  })
  await t.test('redirects are errors', async (t) => {
    const calls = installFetch(t, () => new Response(null, { status: 302 }))
    await assert.rejects(createStore(BASE).collections(), /status 302/)
    assert.ok(calls.every(call => call.init.redirect === 'error'))
    assert.ok(calls.every(call => call.init.signal instanceof AbortSignal))
  })
  await t.test('oversized responses are rejected', async (t) => {
    installFetch(t, () => new Response('x'.repeat(1_048_577), { status: 200 }))
    await assert.rejects(createStore(BASE).collections(), /too large/)
  })
  await t.test('invalid JSON responses are rejected', async (t) => {
    installFetch(t, () => new Response('not-json secret-body', { status: 200 }))
    await assert.rejects(createStore(BASE).collections(), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Invalid Qdrant response')
      return true
    })
  })
})

test('requests time out via AbortSignal', async (t) => {
  const original = globalThis.fetch
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted api-key=super-secret')), { once: true })
    })) as typeof fetch
    const pending = createStore(BASE, 'super-secret').collections()
    const rejection = assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error.message, 'Qdrant request failed')
      return true
    })
    t.mock.timers.tick(10_000)
    await rejection
  } finally {
    t.mock.timers.reset()
    globalThis.fetch = original
  }
})

test('createStore validates the base URL and API key synchronously', () => {
  for (const invalid of [
    '',
    'not-a-url',
    'ftp://qdrant.test:6333',
    'http://user:pass@qdrant.test:6333',
    'http://qdrant.test:6333?token=secret',
    'http://qdrant.test:6333#fragment',
    'http://qdrant.test:6333/path with space',
  ]) assert.throws(() => createStore(invalid), /Invalid Qdrant base URL/)
  assert.throws(() => createStore(BASE, 'bad key with spaces'), /Invalid Qdrant API key/)
  assert.throws(() => createStore(BASE, 42 as unknown as string), /Invalid Qdrant API key/)
  assert.doesNotThrow(() => createStore(`${BASE}/`, '   '))
  assert.doesNotThrow(() => createStore(BASE))
})
