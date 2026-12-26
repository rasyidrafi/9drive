import { COLLECTION_PATTERN, fail, isRecord } from './qdrant-points.js'
import type { Space } from './types.js'

const CONFIG_MISMATCH = 'Qdrant collection configuration mismatch'

export function assertKeywordIndex(entry: unknown) {
  if (schemaTypeOf(entry) !== 'keyword') fail(CONFIG_MISMATCH)
}

function schemaTypeOf(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (!isRecord(entry)) return null
  if (typeof entry.data_type === 'string') return entry.data_type
  if (isRecord(entry.params) && typeof entry.params.type === 'string') return entry.params.type
  if (typeof entry.type === 'string') return entry.type
  return null
}

function collectionVectors(config: unknown) {
  if (!isRecord(config) || !isRecord(config.params) || !isRecord(config.params.vectors))
    fail(CONFIG_MISMATCH)
  const vectors = config.params.vectors
  if ('size' in vectors || 'distance' in vectors) return vectors
  if (isRecord(vectors[''])) return vectors['']
  return fail(CONFIG_MISMATCH)
}

export function assertCollectionConfig(
  data: unknown,
  space: Space,
): Record<string, unknown> | undefined {
  if (!isRecord(data) || !isRecord(data.result)) fail(CONFIG_MISMATCH)
  const result = data.result
  const vectors = collectionVectors(result.config)
  const distance = vectors.distance
  if (
    vectors.size !== space.dimension ||
    typeof distance !== 'string' ||
    distance.toLowerCase() !== 'cosine'
  )
    fail(CONFIG_MISMATCH)
  const schema =
    result.payload_schema ?? (isRecord(result.config) ? result.config.payload_schema : undefined)
  if (schema == null) return undefined
  if (!isRecord(schema)) fail(CONFIG_MISMATCH)
  return schema
}

export function readCollections(data: unknown): string[] {
  const invalidResponse = 'Invalid Qdrant response'
  if (!isRecord(data) || !isRecord(data.result) || !Array.isArray(data.result.collections))
    fail(invalidResponse)
  const names = new Set<string>()
  for (const raw of data.result.collections as unknown[]) {
    const name = isRecord(raw) ? raw.name : raw
    if (typeof name !== 'string') fail(invalidResponse)
    if (COLLECTION_PATTERN.test(name)) names.add(name)
  }
  return [...names].sort()
}
