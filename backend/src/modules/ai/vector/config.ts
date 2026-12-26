import { parseSpaces } from './points.js'
import { createStore } from './qdrant.js'
import type { VectorConfig } from './types.js'

const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 300_000
const DEFAULT_INTERVAL_MS = 10_000

function readInterval(value: string | undefined) {
  const intervalMs = Number(value ?? DEFAULT_INTERVAL_MS)
  if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS)
    throw new Error('Invalid vector sync interval')
  return intervalMs
}

export function vectorConfig(env = process.env): VectorConfig | undefined {
  if (env.AI_VECTOR_ENABLED !== 'true') return
  try {
    const intervalMs = readInterval(env.AI_VECTOR_INTERVAL_MS)
    const apiKey = env.AI_QDRANT_API_KEY
    if (apiKey === undefined || apiKey.trim() === '') throw new Error('Missing Qdrant API key')
    const spaces = parseSpaces(JSON.parse(env.AI_VECTOR_SPACES ?? ''))
    const store = createStore(env.AI_QDRANT_URL ?? '', apiKey)
    return { spaces, store, intervalMs }
  } catch {
    // WHY: A broken optional deployment must not disable storage or workers.
    console.warn('{"event":"ai_vector_invalid_configuration"}')
  }
}
