import { createHash } from 'node:crypto'
import { z } from 'zod'
import { grantSchema, resultSchema } from '../tasks.js'
import type { Point, Source, Space } from './types.js'

const collectionPrefix = 'nine_vector_'
// Match the result size limits for the two vector result schemas.
const maxDimension = { 'image.embedding': 2048, 'face.analysis': 512 } as const
const spaceSchema = grantSchema.extend({
  task: z.enum(['image.embedding', 'face.analysis']),
  dimension: z.number().int().min(1),
}).refine(space => space.dimension <= maxDimension[space.task])
const spacesSchema = z.array(spaceSchema).min(1).max(32)

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

type Profile = Pick<Source, 'task' | 'modelId' | 'modelRevision'>
function profileTuple({ task, modelId, modelRevision }: Profile) {
  return [task, modelId, modelRevision]
}

export function parseSpaces(value: unknown): Space[] {
  const parsed = spacesSchema.safeParse(value)
  if (!parsed.success) throw new Error('Invalid vector spaces configuration')

  const profiles = new Set<string>()
  return parsed.data.map(space => {
    const profile = profileTuple(space)
    const key = JSON.stringify(profile)
    // A job has no configured dimension of its own, so its profile must be unambiguous.
    if (profiles.has(key)) throw new Error('Invalid vector spaces configuration')
    profiles.add(key)
    return { ...space, collection: collectionPrefix + sha256(JSON.stringify([...profile, space.dimension])) }
  })
}

export function findSpace(spaces: Space[], source: Profile): Space | undefined {
  return spaces.find(space => space.task === source.task && space.modelId === source.modelId
    && space.modelRevision === source.modelRevision)
}

function pointId(jobId: string, slot: number): string {
  const hex = sha256(JSON.stringify(['nine-vector-point', jobId, slot]))
  // RFC 9562 UUIDv8: custom SHA-256 bits with explicit version and variant bits.
  const variant = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function normalize(vector: number[], dimension: number): number[] {
  if (vector.length !== dimension) throw new Error('Invalid vector dimension')
  let scale = 0
  for (const component of vector) {
    if (!Number.isFinite(component)) throw new Error('Invalid vector component')
    scale = Math.max(scale, Math.abs(component))
  }
  if (scale === 0) throw new Error('Invalid zero vector')

  // Scale first so finite inputs at either extreme can be normalized without
  // overflowing or rounding a subnormal norm back down before division.
  const scaled = vector.map(component => component / scale)
  const norm = Math.hypot(...scaled)
  return scaled.map(component => (component / norm) || 0)
}

export function derivePoints(space: Space, source: Source): Point[] {
  if (!findSpace([space], source)) throw new Error('Incompatible vector space')
  const { task, dimension } = space
  if ((task !== 'image.embedding' && task !== 'face.analysis')
    || !Number.isInteger(dimension) || dimension < 1 || dimension > maxDimension[task]) {
    throw new Error('Invalid vector space')
  }
  const { id: jobId, userId: ownerId, fileId } = source
  if (![jobId, ownerId, fileId].every(id => typeof id === 'string' && id.length > 0)) {
    throw new Error('Invalid vector provenance')
  }

  const parsed = resultSchema.safeParse(source.result)
  if (!parsed.success || parsed.data.task !== task) throw new Error('Invalid vector result')

  // The result validator serializes the strictly parsed object in schema field order rather
  // than MySQL's object key order. Face and vector array order stays significant.
  const { json } = parsed.data
  const fingerprint = sha256(JSON.stringify([jobId, ownerId, fileId, ...profileTuple(source), dimension, json]))
  const vectors = task === 'image.embedding'
    ? [(JSON.parse(json) as { vector: number[] }).vector]
    : (JSON.parse(json) as { faces: { vector: number[] }[] }).faces.map(face => face.vector)

  // A dimension/zero error in one otherwise well-formed detection must not
  // renumber or suppress other valid faces from the same image.
  return vectors.flatMap((vector, slot) => {
    if (task === 'face.analysis' && (vector.length !== dimension || vector.every(n => n === 0))) return []
    return [{
      id: pointId(jobId, slot),
      payload: { ownerId, jobId, fileId, slot, fingerprint },
      vector: normalize(vector, dimension),
    }]
  })
}
