import {
  MAX_EXCLUDED_POINT_IDS,
  type Hit,
  type IndexAddress,
  type Payload,
  type Point,
  type ReplaceOptions,
  type SearchOptions,
  type Space,
} from './types.js'

const MAX_DIMENSION = 16_384
const MAX_POINTS = 16
const MAX_STRING_LENGTH = 256
const MAX_SLOT = 1_000_000
const MAX_SEARCH_LIMIT = 1_000
const MAX_SEARCH_OFFSET = 100_000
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
  const profileId = readBoundedString(value.profileId)
  if (modelId === null || modelRevision === null || profileId === null) fail(INVALID_SPACE)
  const dimension = readDimension(value.dimension)
  if (typeof collection !== 'string' || !COLLECTION_PATTERN.test(collection))
    fail('Invalid collection name')
  return { profileId, task, modelId, modelRevision, dimension, collection }
}

function readSlot(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SLOT ? value : null
}

function readPayload(value: unknown): Payload | null {
  if (!isRecord(value)) return null
  const ownerId = readBoundedString(value.ownerId)
  const resultId = readBoundedString(value.resultId)
  const profileId = readBoundedString(value.profileId)
  const fileId = readBoundedString(value.fileId)
  const fingerprint = readBoundedString(value.fingerprint)
  const slot = readSlot(value.slot)
  if (ownerId === null || resultId === null || profileId === null || fileId === null || fingerprint === null || slot === null) return null
  return { ownerId, profileId, resultId, fileId, slot, fingerprint }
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
  if (!COLLECTION_PATTERN.test(collection)) fail('Invalid collection name')
  return `/collections/${encodeURIComponent(collection)}`
}

export type Request = (
  path: string,
  options: { method: string; body?: unknown },
) => Promise<unknown>

function validatePoints(
  value: unknown,
  scope: Omit<IndexAddress, 'collection'> & { dimension: number },
) {
  if (!Array.isArray(value) || value.length > MAX_POINTS) fail('Invalid points')
  const ids = new Set<string>()
  const slots = new Set<number>()
  const points: Point[] = []
  for (const raw of value as unknown[]) {
    const point = readPoint(raw, scope.dimension)
    if (
      !point ||
      point.payload.resultId !== scope.resultId ||
      point.payload.ownerId !== scope.ownerId ||
      point.payload.profileId !== scope.profileId ||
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

function condition(key: string, candidate: string) {
  const value = readBoundedString(candidate) ?? fail('Invalid vector scope')
  return { key, match: { value } }
}

export function pointDeletion(address: IndexAddress, exceptIds: string[] = []) {
  return {
    path: `${collectionPath(address)}/points/delete?wait=true&ordering=strong`,
    body: { filter: {
      must: [condition('ownerId', address.ownerId), condition('profileId', address.profileId), condition('resultId', address.resultId)],
      ...(exceptIds.length ? { must_not: [{ has_id: exceptIds }] } : {}),
    } },
  }
}

export function assertMutation(data: unknown) {
  if (!isRecord(data) || !isRecord(data.result) || data.result.status !== 'completed') fail(INVALID_RESPONSE)
}

export async function replacePoints(request: Request, input: ReplaceOptions) {
  const space = validateSpace(input.space)
  if (input.profileId !== space.profileId) fail(INVALID_SPACE)
  const { points, ids } = validatePoints(input.points, { ...input, dimension: space.dimension })
  const { path, body } = pointDeletion({ ...input, collection: space.collection }, [...ids])
  if (points.length) assertMutation(await request(`${collectionPath(space)}/points?wait=true&ordering=strong`, {
    method: 'PUT', body: { points },
  }))
  assertMutation(await request(path, { method: 'POST', body }))
}

function readHit(raw: unknown, scope: { ownerId: string; profileId: string }): Hit {
  if (!isRecord(raw)) fail(INVALID_RESPONSE)
  const id = readResponseId(raw.id)
  const payload = readPayload(raw.payload)
  const score = raw.score
  // WHY: Reject cross-owner data rather than exposing another owner's hit.
  if (
    id === null ||
    !payload ||
    payload.ownerId !== scope.ownerId || payload.profileId !== scope.profileId ||
    typeof score !== 'number' ||
    !Number.isFinite(score)
  )
    fail(INVALID_RESPONSE)
  return { id: String(id), payload, score }
}

function readHits(data: unknown, scope: { ownerId: string; profileId: string }): Hit[] {
  if (!isRecord(data) || !Array.isArray(data.result)) fail(INVALID_RESPONSE)
  const seenIds = new Set<string>()
  const hits: Hit[] = []
  for (const raw of data.result as unknown[]) {
    const hit = readHit(raw, scope)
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

function readExcludedPointIds(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_EXCLUDED_POINT_IDS) fail('Invalid excluded point IDs')
  const ids = new Set<string>()
  for (const candidate of value as unknown[]) {
    const id = readBoundedString(candidate)
    if (id === null || ids.has(id)) fail('Invalid excluded point IDs')
    ids.add(id)
  }
  return [...ids]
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
  return {
    space,
    ownerId,
    vector,
    limit,
    offset,
    scoreThreshold: readSearchThreshold(input.scoreThreshold),
    excludedPointIds: readExcludedPointIds(input.excludedPointIds),
  }
}

export async function searchPoints(request: Request, input: SearchOptions) {
  const { space, ownerId, vector, limit, offset, scoreThreshold, excludedPointIds } = validateSearch(input)
  const data = await request(`${collectionPath(space)}/points/search`, {
    method: 'POST',
    body: {
      vector,
      filter: {
        must: [condition('ownerId', ownerId), condition('profileId', space.profileId)],
        ...(excludedPointIds.length ? { must_not: [{ has_id: excludedPointIds }] } : {}),
      },
      limit,
      offset,
      ...(scoreThreshold === undefined ? {} : { score_threshold: scoreThreshold }),
      params: { exact: true },
      with_payload: true,
      with_vector: false,
    },
  })
  const hits = readHits(data, { ownerId, profileId: space.profileId })
  if (scoreThreshold !== undefined && hits.length > limit) fail(INVALID_RESPONSE)
  // WHY: A server honoring limit/offset never returns more than limit hits; slice defensively otherwise.
  return hits.length > limit ? hits.slice(offset, offset + limit) : hits
}

export async function countPoints(request: Request, options: { space: Space; ownerId: string }): Promise<number> {
  const space = validateSpace(options.space)
  const body = { exact: true, filter: { must: [condition('ownerId', options.ownerId), condition('profileId', space.profileId)] } }
  const data = await request(`${collectionPath(space)}/points/count`, { method: 'POST', body })
  if (!isRecord(data) || !isRecord(data.result)) fail(INVALID_RESPONSE)
  const count = data.result.count
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) fail(INVALID_RESPONSE)
  return count
}

export async function containsPoint(request: Request, options: { space: Space; point: Point }) {
  const space = validateSpace(options.space)
  const { id, payload } = options.point
  if (payload.profileId !== space.profileId) fail(INVALID_SPACE)
  const body = { limit: 1, with_payload: true, with_vector: false, filter: { must: [
    condition('ownerId', payload.ownerId), condition('profileId', payload.profileId),
    condition('resultId', payload.resultId), { has_id: [id] },
  ] } }
  const data = await request(`${collectionPath(space)}/points/scroll`, { method: 'POST', body })
  const row = readSample(data)
  return row !== null && row.id === id && matchesPayload(readPayload(row.payload), payload)
}

function readSample(data: unknown) {
  if (!isRecord(data) || !isRecord(data.result) || !Array.isArray(data.result.points) || data.result.points.length > 1)
    fail(INVALID_RESPONSE)
  const row: unknown = data.result.points.at(0)
  return isRecord(row) ? row : null
}

function matchesPayload(hit: Payload | null, payload: Payload) {
  return hit !== null && hit.ownerId === payload.ownerId && hit.profileId === payload.profileId &&
    hit.resultId === payload.resultId && hit.fileId === payload.fileId && hit.slot === payload.slot && hit.fingerprint === payload.fingerprint
}
