import type { Hit, Payload, Point, ReplaceOptions, SearchOptions, Space } from './types.js'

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
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const INVALID_RESPONSE = 'Invalid Qdrant response'
const INVALID_SPACE = 'Invalid vector space'
export const COLLECTION_PATTERN = /^nine_vector_[a-f0-9]{64}$/

export class QdrantError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QdrantError'
  }
}

export function fail(message: string): never {
  throw new QdrantError(message)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBoundedString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_STRING_LENGTH) return null
  if (value.trim() !== value || CONTROL_CHARS.test(value)) return null
  return value
}

function readDimension(dimension: unknown): number {
  if (
    typeof dimension !== 'number' ||
    !Number.isSafeInteger(dimension) ||
    dimension < 1 ||
    dimension > MAX_DIMENSION
  )
    fail(INVALID_SPACE)
  return dimension
}

export function validateSpace(value: unknown): Space {
  if (!isRecord(value)) fail(INVALID_SPACE)
  const { task, collection } = value
  if (task !== 'image.embedding' && task !== 'face.analysis') fail(INVALID_SPACE)
  const modelId = readBoundedString(value.modelId)
  const modelRevision = readBoundedString(value.modelRevision)
  if (modelId === null || modelRevision === null) fail(INVALID_SPACE)
  const dimension = readDimension(value.dimension)
  if (typeof collection !== 'string' || !COLLECTION_PATTERN.test(collection))
    fail('Invalid collection name')
  return { task, modelId, modelRevision, dimension, collection }
}

function readPayload(value: unknown): Payload | null {
  if (!isRecord(value)) return null
  const ownerId = readBoundedString(value.ownerId)
  const jobId = readBoundedString(value.jobId)
  const fileId = readBoundedString(value.fileId)
  const fingerprint = readBoundedString(value.fingerprint)
  const slot = value.slot
  if (ownerId === null || jobId === null || fileId === null || fingerprint === null) return null
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot > MAX_SLOT)
    return null
  return { ownerId, jobId, fileId, slot, fingerprint }
}

function readVector(value: unknown, dimension: number): number[] | null {
  if (!Array.isArray(value) || value.length !== dimension) return null
  const vector: number[] = []
  // WHY: Read dense numeric slots even if the caller overrides the array iterator.
  for (const component of Array.prototype.values.call(value) as IterableIterator<unknown>) {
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
  if (id === null || !payload || !vector) return null
  return { id, vector, payload }
}

function readResponseId(value: unknown): string | number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  return readBoundedString(value)
}

export function collectionPath({ collection }: Pick<Space, 'collection'>): string {
  return `/collections/${encodeURIComponent(collection)}`
}

export type Request = (
  path: string,
  options: { method: string; body?: unknown },
) => Promise<unknown>

function validatePoints(
  value: unknown,
  { dimension, jobId }: { dimension: number; jobId: string },
) {
  if (!Array.isArray(value) || value.length > MAX_POINTS) fail('Invalid points')
  const ids = new Set<string>()
  const slots = new Set<number>()
  const points: Point[] = []
  for (const raw of value as unknown[]) {
    const point = readPoint(raw, dimension)
    if (
      !point ||
      point.payload.jobId !== jobId ||
      ids.has(point.id) ||
      slots.has(point.payload.slot)
    )
      fail('Invalid point')
    ids.add(point.id)
    slots.add(point.payload.slot)
    points.push(point)
  }
  return { points, ids }
}

function readExistingId(raw: unknown, jobId: string): string | number {
  if (!isRecord(raw)) fail(INVALID_RESPONSE)
  const id = readResponseId(raw.id)
  if (id === null) fail(INVALID_RESPONSE)
  if (raw.payload == null) return id
  if (!isRecord(raw.payload)) fail(INVALID_RESPONSE)
  const payloadJobId = raw.payload.jobId
  if (typeof payloadJobId === 'string' && payloadJobId !== jobId) fail(INVALID_RESPONSE)
  return id
}

async function readScrollPage(
  request: Request,
  { path, jobId, offset }: { path: string; jobId: string; offset: string | number | undefined },
) {
  const body: Record<string, unknown> = {
    filter: { must: [{ key: 'jobId', match: { value: jobId } }] },
    limit: SCROLL_PAGE_SIZE,
    with_payload: true,
    with_vector: false,
  }
  if (offset !== undefined) body.offset = offset
  const data = await request(`${path}/points/scroll`, { method: 'POST', body })
  if (!isRecord(data) || !isRecord(data.result) || !Array.isArray(data.result.points))
    fail(INVALID_RESPONSE)
  return { points: data.result.points as unknown[], next: data.result.next_page_offset }
}

async function scrollExisting(request: Request, { path, jobId }: { path: string; jobId: string }) {
  const existing = new Map<string, string | number>()
  const seenOffsets = new Set<string>()
  let offset: string | number | undefined
  for (let page = 0; page <= MAX_SCROLL_PAGES; page++) {
    const { points, next } = await readScrollPage(request, { path, jobId, offset })
    for (const raw of points) {
      const id = readExistingId(raw, jobId)
      const key = String(id)
      if (!existing.has(key)) existing.set(key, id)
      if (existing.size > MAX_SCROLL_POINTS) fail(INVALID_RESPONSE)
    }
    if (next == null) return [...existing.values()]
    const nextId = readResponseId(next)
    if (nextId === null || seenOffsets.has(String(nextId))) fail(INVALID_RESPONSE)
    seenOffsets.add(String(nextId))
    offset = nextId
  }
  return fail(INVALID_RESPONSE)
}

export async function replacePoints(request: Request, input: ReplaceOptions) {
  const space = validateSpace(input.space)
  const jobId = readBoundedString(input.jobId)
  if (jobId === null) fail('Invalid job ID')
  const { points, ids } = validatePoints(input.points, { dimension: space.dimension, jobId })
  const path = collectionPath(space)
  // WHY: Discover stale slots before writing, but remove them only after replacements are stored.
  const existing = await scrollExisting(request, { path, jobId })
  for (let start = 0; start < points.length; start += UPSERT_CHUNK_SIZE) {
    await request(`${path}/points?wait=true`, {
      method: 'PUT',
      body: { points: points.slice(start, start + UPSERT_CHUNK_SIZE) },
    })
  }
  const stale = existing.filter((id) => !ids.has(String(id)))
  for (let start = 0; start < stale.length; start += DELETE_CHUNK_SIZE) {
    await request(`${path}/points/delete?wait=true`, {
      method: 'POST',
      body: { points: stale.slice(start, start + DELETE_CHUNK_SIZE) },
    })
  }
}

function readHit(raw: unknown, ownerId: string): Hit {
  if (!isRecord(raw)) fail(INVALID_RESPONSE)
  const id = readResponseId(raw.id)
  const payload = readPayload(raw.payload)
  const score = raw.score
  // WHY: Reject cross-owner data rather than exposing another owner's hit.
  if (
    id === null ||
    !payload ||
    payload.ownerId !== ownerId ||
    typeof score !== 'number' ||
    !Number.isFinite(score)
  )
    fail(INVALID_RESPONSE)
  return { id: String(id), payload, score }
}

function readHits(data: unknown, ownerId: string): Hit[] {
  if (!isRecord(data) || !Array.isArray(data.result)) fail(INVALID_RESPONSE)
  const seenIds = new Set<string>()
  const hits: Hit[] = []
  for (const raw of data.result as unknown[]) {
    const hit = readHit(raw, ownerId)
    if (seenIds.has(hit.id)) fail(INVALID_RESPONSE)
    seenIds.add(hit.id)
    hits.push(hit)
  }
  return hits.sort(
    (left, right) =>
      right.score - left.score || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
  )
}

function readSearchThreshold(scoreThreshold: SearchOptions['scoreThreshold']) {
  if (scoreThreshold !== undefined && (!Number.isFinite(scoreThreshold) || Math.abs(scoreThreshold) > 1))
    fail('Invalid search score threshold')
  return scoreThreshold
}

function validateSearch(input: SearchOptions) {
  const space = validateSpace(input.space)
  const ownerId = readBoundedString(input.ownerId) ?? fail('Invalid owner ID')
  const vector = readVector(input.vector, space.dimension)
  if (!vector) fail('Invalid vector')
  const { limit, offset } = input
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)
    fail('Invalid search limit')
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_SEARCH_OFFSET)
    fail('Invalid search offset')
  return { space, ownerId, vector, limit, offset, scoreThreshold: readSearchThreshold(input.scoreThreshold) }
}

export async function searchPoints(request: Request, input: SearchOptions) {
  const { space, ownerId, vector, limit, offset, scoreThreshold } = validateSearch(input)
  const data = await request(`${collectionPath(space)}/points/search`, {
    method: 'POST',
    body: {
      vector,
      filter: { must: [{ key: 'ownerId', match: { value: ownerId } }] },
      limit,
      offset,
      ...(scoreThreshold === undefined ? {} : { score_threshold: scoreThreshold }),
      params: { exact: true },
      with_payload: true,
      with_vector: false,
    },
  })
  const hits = readHits(data, ownerId)
  if (scoreThreshold !== undefined && hits.length > limit) fail(INVALID_RESPONSE)
  // WHY: A server honoring limit/offset never returns more than limit hits; slice defensively otherwise.
  return hits.length > limit ? hits.slice(offset, offset + limit) : hits
}
