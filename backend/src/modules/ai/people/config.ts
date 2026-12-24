import { z } from 'zod'
import type { VectorConfig } from '../vector/types.js'
import type { Calibration } from './types.js'

export type PeopleConfig = VectorConfig & { rules: Map<string, Calibration> }
const score = z.number().positive().max(1)
const rule = z.strictObject({ modelId: z.string(), modelRevision: z.string(), dimension: z.int(),
  accept: score, review: score, margin: score }).refine(r => r.accept > r.review)

// No production thresholds are inferred from an embedding dimension or a model name.
export function peopleConfig(vector?: VectorConfig, env = process.env): PeopleConfig | undefined {
  if (!vector || env.AI_PEOPLE_ENABLED !== 'true') return
  const spaces = vector.spaces.filter(s => s.task === 'face.analysis')
  if (!spaces.length) return
  const rules = new Map<string, Calibration>()
  try {
    for (const r of z.array(rule).max(32).parse(JSON.parse(env.AI_PEOPLE_CALIBRATIONS ?? '[]'))) {
      const space = spaces.find(s => s.dimension === r.dimension && s.modelId === r.modelId && s.modelRevision === r.modelRevision)
      if (!space || rules.has(space.collection)) throw new Error()
      rules.set(space.collection, { accept: r.accept, review: r.review, margin: r.margin })
    }
  } catch {
    rules.clear()
    console.warn('{"event":"ai_people_invalid_calibration"}')
  }
  return { ...vector, spaces, rules }
}
