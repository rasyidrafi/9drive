import { afterEach, describe, jest, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createStore } from '../../src/modules/ai/vector/qdrant.js'
import { derivePoints } from '../../src/modules/ai/vector/points.js'
import type { Point } from '../../src/modules/ai/vector/types.js'
import { imageSpace, loadVectorCatalog, sourceFor } from './vector-fixture.js'

await loadVectorCatalog()

const base = 'http://index.example.test:6333'
const path = `/collections/${imageSpace.collection}`
const address = { ownerId: 'owner-1', profileId: imageSpace.profileId, resultId: 'result-ref', collection: imageSpace.collection }
const search = { space: imageSpace, ownerId: address.ownerId, vector: [0.6, 0.8], limit: 4, offset: 0 }
const owner = { key: 'ownerId', match: { value: address.ownerId } }
const profile = { key: 'profileId', match: { value: address.profileId } }
const result = { key: 'resultId', match: { value: address.resultId } }
const mutation = { result: { status: 'completed' } }

type Call = { method: string; url: string; body: unknown; headers: Headers; signal: AbortSignal | null | undefined; redirect: RequestInit['redirect'] }
function transport(reply: (call: Call, i: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const request = async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
    assert.ok(typeof url === 'string' && options)
    const call = {
      method: options.method ?? 'GET', url: url.slice(base.length),
      body: typeof options.body === 'string' ? JSON.parse(options.body) as unknown : null,
      headers: new Headers(options.headers), signal: options.signal, redirect: options.redirect,
    }
    calls.push(call)
    return await reply(call, calls.length)
  }
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(request, { preconnect: fetch.preconnect }))
  return calls
}

function collection(payload_schema = {}, size = imageSpace.dimension) {
  return { result: { status: 'green', points_count: 1, config: { params: { vectors: { size, distance: 'Cosine' } } }, payload_schema } }
}

test('ensure provisions one exact collection and the scoped payload indexes', async () => {
  const calls = transport(({ method }) => method === 'GET' ? Response.json({}, { status: 404 }) : Response.json(mutation))
  await createStore(base, 'test-key').ensure(imageSpace)
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
    ['GET', path], ['PUT', path], ...Array.from({ length: 3 }, () => ['PUT', `${path}/index?wait=true`]),
  ])
  assert.deepEqual(calls[1].body, { vectors: { size: 2, distance: 'Cosine' } })
  assert.deepEqual(calls.slice(2).map(call => call.body), ['ownerId', 'profileId', 'resultId'].map(name => ({ field_name: name, field_schema: 'keyword' })))
  assert.equal(calls[0].headers.get('api-key'), 'test-key')
})

test('schema mismatch leaves the collection untouched and visible as offline', async () => {
  const calls = transport(() => Response.json(collection({}, 3)))
  const store = createStore(base)
  await assert.rejects(store.ensure(imageSpace), /configuration mismatch/)
  assert.deepEqual(await store.inspect(imageSpace), { state: 'offline', points: null })
  assert.ok(calls.every(call => call.method === 'GET'))
})

test('ensure handles another creator and refuses mismatched required payload index types', async () => {
  const index = { data_type: 'keyword' }
  const calls = transport((_call, indexOfCall) => {
    if (indexOfCall === 1) return Response.json({}, { status: 404 })
    if (indexOfCall === 2) return Response.json({}, { status: 409 })
    return Response.json(collection({ ownerId: index, profileId: index, resultId: { data_type: 'integer' } }))
  })
  await assert.rejects(createStore(base).ensure(imageSpace), /configuration mismatch/)
  assert.deepEqual(calls.map(call => call.method), ['GET', 'PUT', 'GET'])
})

test('replacing a result writes before scoped stale-slot cleanup and never deletes a collection', async () => {
  const calls = transport(() => Response.json(mutation))
  const store = createStore(base)
  const points = derivePoints(imageSpace, sourceFor(imageSpace))
  for (let i = 0; i < 2; i++) await store.replace({ ...address, space: imageSpace, points })
  const write = { url: `${path}/points?wait=true&ordering=strong`, method: 'PUT', body: { points } }
  const deleteStale = { url: `${path}/points/delete?wait=true&ordering=strong`, method: 'POST', body: {
    filter: { must: [owner, profile, result], must_not: [{ has_id: [points[0].id] }] },
  } }
  assert.deepEqual(calls.map(({ url, method, body }) => ({ url, method, body })), [write, deleteStale, write, deleteStale])
})

test('a mismatched owner, result, profile or invalid collection fails before I/O', async () => {
  const calls = transport(() => Response.json(mutation))
  const store = createStore(base)
  const points = derivePoints(imageSpace, sourceFor(imageSpace))
  for (const patch of [{ ownerId: 'owner-2' }, { profileId: 'wrong' }, { resultId: 'wrong' }]) {
    await assert.rejects(store.replace({ ...address, space: imageSpace, points, ...patch }))
  }
  await assert.rejects(store.remove({ ...address, collection: '../foreign' }), /Invalid collection/)
  assert.equal(calls.length, 0)
})

test('cleanup uses only its durable scoped address and verifies 404 before acknowledging removal', async () => {
  const calls = transport(() => Response.json({}, { status: 404 }))
  await createStore(base).remove(address)
  assert.deepEqual(calls.map(({ method, url, body }) => ({ method, url, body })), [
    { method: 'POST', url: `${path}/points/delete?wait=true&ordering=strong`, body: { filter: { must: [owner, profile, result] } } },
    { method: 'GET', url: path, body: null },
  ])
})

test('HTTP success without a completed mutation cannot acknowledge cleanup', async () => {
  transport(() => Response.json({ result: { status: 'acknowledged' } }))
  await assert.rejects(createStore(base).remove(address), /Invalid Qdrant response/)
})

test('exact search uses owner and profile filters, bounded paging and a threshold', async () => {
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const hit = { id: point.id, payload: point.payload, score: 0.75 }
  const calls = transport(() => Response.json({ result: [hit] }))
  assert.deepEqual(await createStore(base).search({ ...search, offset: 2, scoreThreshold: 0.7 }), [hit])
  assert.deepEqual(calls[0].body, {
    vector: search.vector, filter: { must: [owner, profile] }, limit: search.limit,
    offset: 2, score_threshold: 0.7, params: { exact: true }, with_payload: true, with_vector: false,
  })
})

test('search applies a bounded point-id exclusion before Qdrant ranking', async () => {
  const excludedPointIds = ['point-ignored-slot-0', 'point-ignored-slot-3']
  const calls = transport(() => Response.json({ result: [] }))
  await createStore(base).search({ ...search, excludedPointIds })
  assert.deepEqual(calls[0].body, {
    vector: search.vector,
    filter: { must: [owner, profile], must_not: [{ has_id: excludedPointIds }] },
    limit: search.limit, offset: search.offset, params: { exact: true }, with_payload: true, with_vector: false,
  })

  const store = createStore(base)
  for (const invalid of [
    Array.from({ length: 257 }, (_, index) => `point-${index}`),
    ['duplicate', 'duplicate'], [''], ['x'.repeat(257)],
  ]) await assert.rejects(store.search({ ...search, excludedPointIds: invalid }))
  assert.equal(calls.length, 1)
})

test('search rejects cross-scope responses and invalid arguments', async () => {
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const calls = transport(() => Response.json({ result: [{ ...point, score: 1, payload: { ...point.payload, profileId: 'foreign' } }] }))
  const store = createStore(base)
  for (const patch of [
    { limit: 0 }, { limit: 1.5 }, { offset: -1 }, { scoreThreshold: Infinity },
    { vector: [1] }, { vector: [1, Infinity] }, { ownerId: ' ' },
  ]) {
    await assert.rejects(store.search({ ...search, ...patch }))
  }
  assert.equal(calls.length, 0)
  await assert.rejects(store.search(search), /Invalid Qdrant response/)
})

test('coverage counts the exact owner/profile and verifies the canonical fingerprint of a sampled point', async () => {
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const calls = transport(({ url }) => url.endsWith('/count') ? Response.json({ result: { count: 1 } }) :
    Response.json({ result: { points: [{ id: point.id, payload: { ...point.payload, fingerprint: 'stale' } }] } }))
  const store = createStore(base)
  assert.equal(await store.count(search), 1)
  assert.equal(await store.contains({ space: imageSpace, point }), false)
  assert.deepEqual(calls[0].body, { exact: true, filter: { must: [owner, profile] } })
  assert.deepEqual(calls[1].body, {
    limit: 1, with_payload: true, with_vector: false, filter: { must: [owner, profile, result, { has_id: [point.id] }] },
  })
})

test('outage details are sanitized and transport health never throws', async () => {
  transport(({ signal }) => {
    assert.ok(signal instanceof AbortSignal)
    return Response.json({ secret: 'provider-private-content' }, { status: 503 })
  })
  const store = createStore(base, 'test-key')
  assert.equal(await store.healthy(), false)
  await assert.rejects(store.search(search), { message: 'Qdrant request failed (status 503)' })
})

test('ensure reuses a matching collection and creates only missing keyword indexes', async () => {
  const keyword = { data_type: 'keyword' }
  const calls = transport(({ method }) => method === 'GET'
    ? Response.json(collection({ ownerId: keyword, profileId: keyword })) : Response.json(mutation))
  const store = createStore(base)
  await store.ensure(imageSpace)
  assert.deepEqual(await store.inspect(imageSpace), { state: 'ready', points: 1 })
  assert.deepEqual(calls.map(({ method, url, body }) => ({ method, url, body })), [
    { method: 'GET', url: path, body: null },
    { method: 'PUT', url: `${path}/index?wait=true`, body: { field_name: 'resultId', field_schema: 'keyword' } },
    { method: 'GET', url: path, body: null },
  ])
})

test('when a peer creates the correct collection, ensure reuses it without rewriting indexes', async () => {
  const keyword = { data_type: 'keyword' }
  const calls = transport((_call, i) => {
    if (i === 1) return Response.json({}, { status: 404 })
    if (i === 2) return Response.json({}, { status: 409 })
    return Response.json(collection({ ownerId: keyword, profileId: keyword, resultId: keyword }))
  })
  await createStore(base).ensure(imageSpace)
  assert.deepEqual(calls.map(({ method, url }) => ({ method, url })), [
    { method: 'GET', url: path }, { method: 'PUT', url: path }, { method: 'GET', url: path },
  ])
})

test('invalid collection namespace, tasks and dimensions are rejected before any request', async () => {
  const calls = transport(() => Response.json(mutation))
  const store = createStore(base)
  for (const collection of ['other-collection', `nine_vector_${'A'.repeat(64)}`]) {
    await assert.rejects(store.ensure({ ...imageSpace, collection }), /Invalid collection name/)
    await assert.rejects(store.search({ ...search, space: { ...imageSpace, collection } }), /Invalid collection name/)
  }
  for (const dimension of [0, 1.5, 16_385]) {
    await assert.rejects(store.ensure({ ...imageSpace, dimension }), /Invalid vector space/)
  }
  await assert.rejects(store.ensure({ ...imageSpace, task: 'image.caption' as typeof imageSpace.task }), /Invalid vector space/)
  assert.equal(calls.length, 0)
})

test('replacement rejects invalid vectors and duplicate ids or slots before any request', async () => {
  const calls = transport(() => Response.json(mutation))
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const newId = derivePoints(imageSpace, sourceFor(imageSpace, { id: 'different-result' }))[0].id
  const store = createStore(base)
  const cases: [string, Point[]][] = [
    ['wrong dimension', [{ ...point, vector: [1] }]],
    ['nonfinite component', [{ ...point, vector: [1, NaN] }]],
    ['duplicate slot', [point, { ...point, id: newId }]],
    ['duplicate point id', [point, { ...point, payload: { ...point.payload, slot: 1 } }]],
  ]
  for (const [label, points] of cases) {
    await assert.rejects(store.replace({ ...address, space: imageSpace, points }), /Invalid point/, label)
  }
  assert.equal(calls.length, 0)
})

test('search sorts by descending score with deterministic ties before slicing an overlong page', async () => {
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const hit = (id: string, score: number) => ({ id, score, payload: point.payload })
  const hits = [hit('d', -1), hit('b', 0.5), hit('a', 0.5), hit('c', 1)]
  transport(() => Response.json({ result: hits }))
  const store = createStore(base)
  const page = await store.search({ ...search, limit: 2, offset: 1 })
  assert.deepEqual(page.map(row => [row.id, row.score]), [['a', 0.5], ['b', 0.5]])
  await assert.rejects(store.search({ ...search, limit: 2, scoreThreshold: 0.5 }), /Invalid Qdrant response/)
})

describe('search fails closed on malformed hits, missing lineage, cross-owner data and duplicate ids', () => {
  const [point] = derivePoints(imageSpace, sourceFor(imageSpace))
  const hit = { id: point.id, payload: point.payload, score: 1 }
  const { resultId: _resultId, ...withoutResult } = hit.payload
  const cases: [string, unknown][] = [
    ['cross-owner payload', [{ ...hit, payload: { ...hit.payload, ownerId: 'owner-2' } }]],
    ['missing result provenance', [{ ...hit, payload: withoutResult }]],
    ['duplicate point id', [hit, { ...hit, score: 0 }]],
    ['negative slot', [{ ...hit, payload: { ...hit.payload, slot: -1 } }]],
    ['non-numeric score', [{ ...hit, score: 'high' }]],
    ['missing payload', [{ id: hit.id, score: 1 }]],
    ['invalid id', [{ ...hit, id: { nested: true } }]],
    ['non-array results', { points: [] }],
  ]
  for (const [label, result] of cases) {
    test(label, async () => {
      transport(() => Response.json({ result }))
      await assert.rejects(createStore(base).search(search), /Invalid Qdrant response/)
    })
  }
})

test('a filtered delete returning 404 cannot acknowledge cleanup if the collection still exists', async () => {
  const calls = transport(({ method }) => method === 'GET'
    ? Response.json(collection()) : Response.json({}, { status: 404 }))
  await assert.rejects(createStore(base).remove(address), /status 404/)
  assert.deepEqual(calls.map(({ method }) => method), ['POST', 'GET'])
})

test('createStore validates URL and key synchronously and strips a trailing slash and blank key', async () => {
  for (const invalid of [
    '', 'not-a-url', 'ftp://index.example.test:6333', 'http://user:pass@index.example.test:6333',
    `${base}?token=secret`, `${base}#fragment`, `${base}/path with space`,
  ]) assert.throws(() => createStore(invalid), /Invalid Qdrant base URL/)
  for (const invalid of ['bad key with spaces', 'bad\nkey', 'x'.repeat(1_025), 42 as unknown as string]) {
    assert.throws(() => createStore(base, invalid), /Invalid Qdrant API key/)
  }
  assert.doesNotThrow(() => createStore(base))
  const calls = transport(() => Response.json({ result: [] }))
  assert.equal(await createStore(`${base}/`, '   ').healthy(), true)
  assert.equal(calls[0].url, '/healthz')
  assert.equal(calls[0].headers.get('api-key'), null)
})

test('requests time out via AbortSignal without exposing transport details', async () => {
  jest.useFakeTimers()
  const calls = transport(({ signal }) => new Promise<Response>((_resolve, reject) => {
    assert.ok(signal)
    signal.addEventListener('abort', () => reject(new Error(`backend ${base}, key=private-key`)), { once: true })
  }))
  try {
    const request = createStore(base, 'private-key').search(search)
    const rejected = assert.rejects(request, { message: 'Qdrant request failed' })
    jest.advanceTimersByTime(10_000)
    await rejected
    assert.equal(calls[0].signal?.aborted, true)
  } finally {
    jest.useRealTimers()
  }
})

test('requests disallow redirects and reject oversized and malformed response bodies', async () => {
  const replies = [
    () => new Response(null, { status: 302 }),
    () => new Response('x'.repeat(1_048_577)),
    () => new Response('malformed private backend response'),
  ]
  const calls = transport((_call, i) => replies[i - 1]())
  const store = createStore(base)
  await assert.rejects(store.search(search), { message: 'Qdrant request failed (status 302)' })
  await assert.rejects(store.search(search), { message: 'Qdrant response too large' })
  await assert.rejects(store.search(search), { message: 'Invalid Qdrant response' })
  assert.ok(calls.every(({ redirect, signal }) => redirect === 'error' && signal instanceof AbortSignal))
})

test('failed connections report unhealthy and never expose backend URLs or keys', async () => {
  transport(() => { throw new Error(`backend ${base}, api-key=private-key`) })
  const store = createStore(base, 'private-key')
  assert.equal(await store.healthy(), false)
  await assert.rejects(store.search(search), { message: 'Qdrant request failed' })
})

afterEach(() => { mock.restore() })
