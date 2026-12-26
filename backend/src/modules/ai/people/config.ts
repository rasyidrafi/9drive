import { z } from 'zod'
import type { VectorConfig } from '../vector/types.js'
import type { Calibration } from './types.js'

export type PeopleConfig = VectorConfig & { rules: Map<string, Calibration> }
const MAX_CALIBRATIONS = 32
const score = z.number().positive().max(1)
const rule = z
  .strictObject({
    modelId: z.string(),
    modelRevision: z.string(),
    dimension: z.int(),
    accept: score,
    review: score,
    margin: score,
  })
  .refine((entry) => entry.accept > entry.review)

// WHY: No production thresholds are inferred from an embedding dimension or a model name.
export function peopleConfig(vector?: VectorConfig, env = process.env): PeopleConfig | undefined {
  if (!vector || env.AI_PEOPLE_ENABLED !== 'true') return
  const spaces = vector.spaces.filter((space) => space.task === 'face.analysis')
  if (!spaces.length) return
  const rules = new Map<string, Calibration>()
  try {
    for (const entry of z
      .array(rule)
      .max(MAX_CALIBRATIONS)
      .parse(JSON.parse(env.AI_PEOPLE_CALIBRATIONS ?? '[]'))) {
      const space = spaces.find(
        (space) =>
          space.dimension === entry.dimension &&
          space.modelId === entry.modelId &&
          space.modelRevision === entry.modelRevision,
      )
      if (!space || rules.has(space.collection)) throw new Error()
      rules.set(space.collection, {
        accept: entry.accept,
        review: entry.review,
        margin: entry.margin,
      })
    }
  } catch {
    rules.clear()
    console.warn('{"event":"ai_people_invalid_calibration"}')
  }
  return { ...vector, spaces, rules }
}
