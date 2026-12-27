import { allProfiles } from '../profiles.js'
import { profileSpace } from './points.js'
import { createStore } from './qdrant.js'
import type { VectorIndexingMode, VectorSettings } from './types.js'

const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = 300_000
const DEFAULT_INTERVAL_MS = 10_000

function readInterval(value: string | undefined) {
  const intervalMs = Number(value ?? DEFAULT_INTERVAL_MS)
  if (!Number.isInteger(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS)
    throw new Error('Invalid vector sync interval')
  return intervalMs
}

function readIndexingMode(value: string | undefined): VectorIndexingMode {
  if (value === undefined || value === 'embedded') return 'embedded'
  if (value === 'dedicated') return 'dedicated'
  throw new Error('Invalid vector indexing mode')
}

export function vectorConfig(env = process.env): VectorSettings | undefined {
  if (env.AI_VECTOR_ENABLED !== 'true') return
  try {
    const indexingMode = readIndexingMode(env.AI_VECTOR_INDEXING_MODE)
    const intervalMs = readInterval(env.AI_VECTOR_INTERVAL_MS)
    const apiKey = env.AI_QDRANT_API_KEY
    if (apiKey === undefined || apiKey.trim() === '') throw new Error('Missing Qdrant API key')
    const store = createStore(env.AI_QDRANT_URL ?? '', apiKey)
    return {
      get spaces() {
        return allProfiles().map(profileSpace)
      },
      store, intervalMs, indexingMode,
    }
  } catch {
    // WHY: A broken optional deployment must not disable storage or workers.
    console.warn('{"event":"ai_vector_invalid_configuration"}')
  }
}
