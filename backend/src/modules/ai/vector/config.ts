import { parseSpaces } from './points.js'
import { createStore } from './qdrant.js'
import type { VectorConfig } from './types.js'

export function vectorConfig(env = process.env): VectorConfig | undefined {
  if (env.AI_VECTOR_ENABLED !== 'true') return
  try {
    const intervalMs = Number(env.AI_VECTOR_INTERVAL_MS ?? '10000')
    if (!Number.isInteger(intervalMs) || intervalMs < 1000 || intervalMs > 300000 || !env.AI_QDRANT_API_KEY?.trim()) throw new Error()
    const spaces = parseSpaces(JSON.parse(env.AI_VECTOR_SPACES ?? ''))
    const store = createStore(env.AI_QDRANT_URL ?? '', env.AI_QDRANT_API_KEY)
    return { spaces, store, intervalMs }
  } catch {
    // A broken optional deployment must not disable storage or workers.
    console.warn('{"event":"ai_vector_invalid_configuration"}')
  }
}
