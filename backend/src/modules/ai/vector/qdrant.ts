import { Agent } from 'undici'
import { lookup } from 'node:dns/promises'
import type { Hit, Payload, Point, Space, Store } from './types.js'

// Qdrant v1.15.5 REST adapter for the phase-3 vector Store contract.
// MySQL remains the source of truth; Qdrant only holds a derived index, so
// every mutation here is repeatable: rerunning replace() for a job converges
// the collection to exactly the points supplied for that job.

const COLLECTION_PATTERN = /^nine_vector_[a-f0-9]{64}$/
const TIMEOUT_MS = 10_000
const MAX_RESPONSE_BYTES = 1_048_576
const MAX_DIMENSION = 16_384
const MAX_POINTS = 1_024
const MAX_STRING_LENGTH = 256
const MAX_SLOT = 1_000_000
const MAX_SEARCH_LIMIT = 1_000
const MAX_SEARCH_OFFSET = 100_000
const SCROLL_PAGE_SIZE = 100
const MAX_SCROLL_POINTS = 10_000
const MAX_SCROLL_PAGES = MAX_SCROLL_POINTS / SCROLL_PAGE_SIZE
const UPSERT_CHUNK_SIZE = 128
const DELETE_CHUNK_SIZE = 256
const INDEXED_FIELDS = ['ownerId', 'jobId'] as const
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

class QdrantError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QdrantError'
  }
}

function fail(message: string): never {
  throw new QdrantError(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBoundedString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_STRING_LENGTH) return null
  if (value.trim() !== value || CONTROL_CHARS.test(value)) return null
  return value
}

function validateSpace(value: unknown): Space {
  if (!isRecord(value)) fail('Invalid vector space')
  const task = value.task
  if (task !== 'image.embedding' && task !== 'face.analysis') fail('Invalid vector space')
  const modelId = readBoundedString(value.modelId)
  const modelRevision = readBoundedString(value.modelRevision)
  if (!modelId || !modelRevision) fail('Invalid vector space')
  const dimension = value.dimension
  if (typeof dimension !== 'number' || !Number.isSafeInteger(dimension)
    || dimension < 1 || dimension > MAX_DIMENSION) fail('Invalid vector space')
  if (typeof value.collection !== 'string' || !COLLECTION_PATTERN.test(value.collection)) {
    fail('Invalid collection name')
  }
  return { task, modelId, modelRevision, dimension, collection: value.collection }
}

function readPayload(value: unknown): Payload | null {
  if (!isRecord(value)) return null
  const ownerId = readBoundedString(value.ownerId)
  const jobId = readBoundedString(value.jobId)
  const fileId = readBoundedString(value.fileId)
  const fingerprint = readBoundedString(value.fingerprint)
  const slot = value.slot
  if (!ownerId || !jobId || !fileId || !fingerprint) return null
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot > MAX_SLOT) return null
  return { ownerId, jobId, fileId, slot, fingerprint }
}

function readVector(value: unknown, dimension: number): number[] | null {
  if (!Array.isArray(value) || value.length !== dimension) return null
  const vector: number[] = []
  for (let index = 0; index < value.length; index++) {
    const component: unknown = value[index]
    if (typeof component !== 'number' || !Number.isFinite(component)) return null
    vector.push(component === 0 ? 0 : component)
  }
  return vector
}

function readPoint(value: unknown, dimension: number): Point | null {
  if (!isRecord(value)) return null
  const id = readBoundedString(value.id)
  const payload = readPayload(value.payload)
  const vector = readVector(value.vector, dimension)
  if (!id || !payload || !vector) return null
  return { id, payload, vector }
}

function readResponseId(value: unknown): string | number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  return readBoundedString(value)
}

function parseBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048
    || /[\u0000-\u0020\u007f]/.test(value)) fail('Invalid Qdrant base URL')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail('Invalid Qdrant base URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail('Invalid Qdrant base URL')
  if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) {
    fail('Invalid Qdrant base URL')
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

function readApiKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail('Invalid Qdrant API key')
  if (value.trim() === '') return undefined
  if (value.length > 1024 || /[\u0000-\u0020\u007f]/.test(value)) fail('Invalid Qdrant API key')
  return value
}

// Bound decompressed bytes before parsing; never include a response body in errors.
async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      fail('Qdrant response too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function schemaTypeOf(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (!isRecord(entry)) return null
  if (typeof entry.data_type === 'string') return entry.data_type
  if (isRecord(entry.params) && typeof entry.params.type === 'string') return entry.params.type
  if (typeof entry.type === 'string') return entry.type
  return null
}

export function createStore(url: string, apiKey?: string): Store {
  const base = parseBaseUrl(url)
  // During a broker + Qdrant outage, concurrent failed DNS lookups must not
  // occupy every libuv thread needed for storage I/O. One host per adapter.
  const resolve = (host: string) => lookup(host).finally(() => { resolving = undefined })
  let resolving: ReturnType<typeof resolve> | undefined
  const dispatcher = new Agent({
    connections: 4,
    connect: {
      timeout: 2500, autoSelectFamily: false,
      lookup(host, _options, callback) {
        void (resolving ??= resolve(host)).then(({ address, family }) => callback(null, address, family),
          err => callback(err, '', 0))
      },
    },
  })
  const key = readApiKey(apiKey)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (key) headers['api-key'] = key

  async function rawRequest(
    path: string,
    options: { method: string; body?: unknown; parseJson?: boolean } = { method: 'GET' },
  ): Promise<{ status: number; data: unknown }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const init: RequestInit & { dispatcher: Agent } = {
        dispatcher,
        method: options.method,
        headers: options.body === undefined
          ? { ...headers }
          : { ...headers, 'content-type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
        redirect: 'error',
      }
      const response = await globalThis.fetch(`${base}${path}`, init)
      const { status } = response
      if (status === 0) fail('Qdrant request failed')
      const text = await readBoundedBody(response)
      if (options.parseJson === false || text.trim() === '') return { status, data: null }
      let data: unknown
      try {
        data = JSON.parse(text) as unknown
      } catch {
        fail('Invalid Qdrant response')
      }
      return { status, data }
    } catch (error) {
      if (error instanceof QdrantError) throw error
      return fail('Qdrant request failed')
    } finally {
      clearTimeout(timer)
    }
  }

  async function request(
    path: string,
    options: { method: string; body?: unknown },
  ): Promise<unknown> {
    const { status, data } = await rawRequest(path, options)
    if (status < 200 || status >= 300) fail(`Qdrant request failed (status ${status})`)
    return data
  }

  function collectionPath(space: Space): string {
    return `/collections/${encodeURIComponent(space.collection)}`
  }

  async function getCollection(path: string): Promise<{ found: true; data: unknown } | { found: false }> {
    const { status, data } = await rawRequest(path, { method: 'GET' })
    if (status === 404) return { found: false }
    if (status < 200 || status >= 300) fail(`Qdrant request failed (status ${status})`)
    return { found: true, data }
  }

  function assertCollectionConfig(data: unknown, space: Space): Record<string, unknown> | undefined {
    if (!isRecord(data) || !isRecord(data.result)) fail('Qdrant collection configuration mismatch')
    const result = data.result
    const params = isRecord(result.config) ? result.config.params : undefined
    if (!isRecord(params)) fail('Qdrant collection configuration mismatch')
    const vectorsRaw = params.vectors
    if (!isRecord(vectorsRaw)) fail('Qdrant collection configuration mismatch')
    let vectors: Record<string, unknown>
    if ('size' in vectorsRaw || 'distance' in vectorsRaw) {
      vectors = vectorsRaw
    } else if (isRecord(vectorsRaw[''])) {
      vectors = vectorsRaw['']
    } else {
      fail('Qdrant collection configuration mismatch')
    }
    const distance = vectors.distance
    if (vectors.size !== space.dimension
      || typeof distance !== 'string'
      || distance.toLowerCase() !== 'cosine') {
      fail('Qdrant collection configuration mismatch')
    }
    const schema = result.payload_schema ?? (isRecord(result.config) ? result.config.payload_schema : undefined)
    if (schema === undefined || schema === null) return undefined
    if (!isRecord(schema)) fail('Qdrant collection configuration mismatch')
    return schema
  }

  async function ensureIndexes(path: string, schema: Record<string, unknown> | undefined): Promise<void> {
    for (const field of INDEXED_FIELDS) {
      const entry = schema?.[field]
      if (entry !== undefined) {
        if (schemaTypeOf(entry) !== 'keyword') fail('Qdrant collection configuration mismatch')
        continue
      }
      const { status } = await rawRequest(`${path}/index?wait=true`, {
        method: 'PUT',
        body: { field_name: field, field_schema: 'keyword' },
      })
      if (status < 200 || status >= 300) fail(`Qdrant request failed (status ${status})`)
    }
  }

  async function healthy(): Promise<boolean> {
    try {
      const { status } = await rawRequest('/healthz', { method: 'GET', parseJson: false })
      return status >= 200 && status < 300
    } catch {
      return false
    }
  }

  async function ensure(spaceInput: Space): Promise<void> {
    const space = validateSpace(spaceInput)
    const path = collectionPath(space)
    const existing = await getCollection(path)
    if (existing.found) {
      const schema = assertCollectionConfig(existing.data, space)
      await ensureIndexes(path, schema)
      return
    }
    const created = await rawRequest(path, {
      method: 'PUT',
      body: { vectors: { size: space.dimension, distance: 'Cosine' } },
    })
    if (created.status >= 200 && created.status < 300) {
      await ensureIndexes(path, {})
      return
    }
    // A peer may have created the collection between the GET and the PUT.
    const raced = await getCollection(path)
    if (!raced.found) fail(`Qdrant request failed (status ${created.status})`)
    const schema = assertCollectionConfig(raced.data, space)
    await ensureIndexes(path, schema)
  }

  async function replace(spaceInput: Space, jobIdInput: string, pointsInput: Point[]): Promise<void> {
    const space = validateSpace(spaceInput)
    const jobId = readBoundedString(jobIdInput)
    if (!jobId) fail('Invalid job ID')
    if (!Array.isArray(pointsInput) || pointsInput.length > MAX_POINTS) fail('Invalid points')
    const points: Point[] = []
    const newIds = new Set<string>()
    const newSlots = new Set<number>()
    for (const raw of pointsInput as unknown[]) {
      const point = readPoint(raw, space.dimension)
      if (!point) fail('Invalid point')
      if (point.payload.jobId !== jobId) fail('Invalid point')
      if (newIds.has(point.id) || newSlots.has(point.payload.slot)) fail('Invalid point')
      newIds.add(point.id)
      newSlots.add(point.payload.slot)
      points.push(point)
    }
    const path = collectionPath(space)

    // Find the job's current points so stale slots can be removed after the
    // replacements are stored. Scrolling is paginated and bounded.
    const existingIds: (string | number)[] = []
    const seenExisting = new Set<string>()
    const seenOffsets = new Set<string>()
    let offset: string | number | undefined
    for (let page = 0; page <= MAX_SCROLL_PAGES; page++) {
      const body: Record<string, unknown> = {
        filter: { must: [{ key: 'jobId', match: { value: jobId } }] },
        limit: SCROLL_PAGE_SIZE,
        with_payload: true,
        with_vector: false,
      }
      if (offset !== undefined) body.offset = offset
      const data = await request(`${path}/points/scroll`, { method: 'POST', body })
      if (!isRecord(data) || !isRecord(data.result) || !Array.isArray(data.result.points)) {
        fail('Invalid Qdrant response')
      }
      for (const raw of data.result.points as unknown[]) {
        if (!isRecord(raw)) fail('Invalid Qdrant response')
        const id = readResponseId(raw.id)
        if (id === null) fail('Invalid Qdrant response')
        if (raw.payload !== undefined && raw.payload !== null) {
          if (!isRecord(raw.payload)) fail('Invalid Qdrant response')
          const payloadJobId = raw.payload.jobId
          if (typeof payloadJobId === 'string' && payloadJobId !== jobId) {
            fail('Invalid Qdrant response')
          }
        }
        const key = String(id)
        if (!seenExisting.has(key)) {
          seenExisting.add(key)
          existingIds.push(id)
          if (existingIds.length > MAX_SCROLL_POINTS) fail('Invalid Qdrant response')
        }
      }
      const next: unknown = data.result.next_page_offset
      if (next === null || next === undefined) break
      const nextId = readResponseId(next)
      if (nextId === null || seenOffsets.has(String(nextId))) fail('Invalid Qdrant response')
      seenOffsets.add(String(nextId))
      offset = nextId
      if (page === MAX_SCROLL_PAGES) fail('Invalid Qdrant response')
    }

    for (let start = 0; start < points.length; start += UPSERT_CHUNK_SIZE) {
      const chunk = points.slice(start, start + UPSERT_CHUNK_SIZE)
      await request(`${path}/points?wait=true`, {
        method: 'PUT',
        body: { points: chunk.map(point => ({ id: point.id, vector: point.vector, payload: point.payload })) },
      })
    }

    const stale = existingIds.filter(id => !newIds.has(String(id)))
    for (let start = 0; start < stale.length; start += DELETE_CHUNK_SIZE) {
      await request(`${path}/points/delete?wait=true`, {
        method: 'POST',
        body: { points: stale.slice(start, start + DELETE_CHUNK_SIZE) },
      })
    }
  }

  async function search(
    spaceInput: Space,
    ownerIdInput: string,
    vectorInput: number[],
    limitInput: number,
    offsetInput: number,
  ): Promise<Hit[]> {
    const space = validateSpace(spaceInput)
    const ownerId = readBoundedString(ownerIdInput)
    if (!ownerId) fail('Invalid owner ID')
    const vector = readVector(vectorInput, space.dimension)
    if (!vector) fail('Invalid vector')
    if (!Number.isSafeInteger(limitInput) || limitInput < 1 || limitInput > MAX_SEARCH_LIMIT) {
      fail('Invalid search limit')
    }
    if (!Number.isSafeInteger(offsetInput) || offsetInput < 0 || offsetInput > MAX_SEARCH_OFFSET) {
      fail('Invalid search offset')
    }
    const data = await request(`${collectionPath(space)}/points/search`, {
      method: 'POST',
      body: {
        vector,
        filter: { must: [{ key: 'ownerId', match: { value: ownerId } }] },
        limit: limitInput,
        offset: offsetInput,
        params: { exact: true },
        with_payload: true,
        with_vector: false,
      },
    })
    if (!isRecord(data) || !Array.isArray(data.result)) fail('Invalid Qdrant response')
    const hits: Hit[] = []
    const seenIds = new Set<string>()
    for (const raw of data.result as unknown[]) {
      if (!isRecord(raw)) fail('Invalid Qdrant response')
      const rawId = readResponseId(raw.id)
      const payload = readPayload(raw.payload)
      const score = raw.score
      if (rawId === null || !payload || typeof score !== 'number' || !Number.isFinite(score)) {
        fail('Invalid Qdrant response')
      }
      // Fail closed on cross-owner data instead of leaking another owner's hit.
      if (payload.ownerId !== ownerId) fail('Invalid Qdrant response')
      const id = String(rawId)
      if (seenIds.has(id)) fail('Invalid Qdrant response')
      seenIds.add(id)
      hits.push({ id, payload, score })
    }
    hits.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    // A server honouring limit/offset never returns more than limit hits. If
    // one ignores those parameters, slice the requested window defensively.
    if (hits.length > limitInput) return hits.slice(offsetInput, offsetInput + limitInput)
    return hits
  }

  async function collections(): Promise<string[]> {
    const data = await request('/collections', { method: 'GET' })
    if (!isRecord(data) || !isRecord(data.result) || !Array.isArray(data.result.collections)) {
      fail('Invalid Qdrant response')
    }
    const names: string[] = []
    for (const raw of data.result.collections as unknown[]) {
      let name: unknown = raw
      if (isRecord(raw)) name = raw.name
      else if (typeof raw !== 'string') fail('Invalid Qdrant response')
      if (typeof name !== 'string') fail('Invalid Qdrant response')
      if (COLLECTION_PATTERN.test(name)) names.push(name)
    }
    return [...new Set(names)].sort()
  }

  async function drop(collection: string): Promise<void> {
    if (typeof collection !== 'string' || !COLLECTION_PATTERN.test(collection)) {
      fail('Invalid collection name')
    }
    const { status } = await rawRequest(`/collections/${encodeURIComponent(collection)}`, { method: 'DELETE' })
    // Dropping an absent dedicated collection has already reached the target.
    if ((status >= 200 && status < 300) || status === 404) return
    fail(`Qdrant request failed (status ${status})`)
  }

  return { healthy, ensure, replace, search, collections, drop }
}
